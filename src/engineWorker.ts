import { FILTER_META, type Adjustments, type FilterPreset, type Point, type Quad, type Rotation } from './types';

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

interface CachedImageBuffer {
  rgba: Uint8Array;
  width: number;
  height: number;
}

interface KeyedImageBuffer extends CachedImageBuffer {
  key: string;
}

let wasm: WasmExports | null = null;
const sourceCache = new Map<string, CachedImageBuffer>();
let warpCache: KeyedImageBuffer | null = null;
let presetCache: KeyedImageBuffer | null = null;

function requireWasm(): WasmExports {
  if (!wasm) throw new Error('WASM worker not initialized');
  return wasm;
}

function copyIntoWasm(exports: WasmExports, data: Uint8Array): number {
  const ptr = exports.alloc(data.byteLength);
  if (!ptr) throw new Error('WASM allocation failed');
  new Uint8Array(exports.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function takeWasmResultBytes(exports: WasmExports): { data: Uint8Array; width: number; height: number } {
  const ptr = exports.result_ptr();
  const len = exports.result_len();
  const width = exports.result_width();
  const height = exports.result_height();
  const copied =
    len > 0 && ptr !== 0
      ? new Uint8Array(exports.memory.buffer, ptr, len).slice()
      : new Uint8Array(0);
  exports.free_result();
  return { data: copied, width, height };
}

function setSourceEntry(key: string, rgba: Uint8Array, width: number, height: number): void {
  if (sourceCache.has(key)) {
    sourceCache.delete(key);
  }
  while (sourceCache.size >= 2) {
    const oldest = sourceCache.keys().next().value;
    if (oldest !== undefined) sourceCache.delete(oldest);
    else break;
  }
  sourceCache.set(key, { rgba, width, height });
}

function resolveSourceEntry(
  sourceKey: string | undefined,
  buffer: ArrayBuffer | null,
  srcW: number,
  srcH: number,
): CachedImageBuffer {
  if (buffer) {
    const rgba = new Uint8Array(buffer);
    if (sourceKey) {
      setSourceEntry(sourceKey, rgba, srcW, srcH);
    }
    return { rgba, width: srcW, height: srcH };
  }
  if (sourceKey) {
    const cached = sourceCache.get(sourceKey);
    if (cached) {
      // Touch entry to preserve LRU ordering across active page switches.
      sourceCache.delete(sourceKey);
      sourceCache.set(sourceKey, cached);
      return cached;
    }
  }
  throw new Error('SOURCE_CACHE_MISS');
}

function serializeQuad(quad: Quad): string {
  return quad.map((p) => `${p.x.toFixed(5)},${p.y.toFixed(5)}`).join(';');
}

function runWarpAndRotateWasm(
  exports: WasmExports,
  src: CachedImageBuffer,
  quad: Quad,
  maxDim: number,
  rotation: Rotation,
): CachedImageBuffer {
  const ptr = copyIntoWasm(exports, src.rgba);
  try {
    const ok = exports.warp_rotate_rgba(
      ptr,
      src.width,
      src.height,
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
    if (ok !== 1) {
      exports.free_result();
      throw new Error('WASM warp_rotate_rgba failed');
    }
    const res = takeWasmResultBytes(exports);
    return { rgba: res.data, width: res.width, height: res.height };
  } finally {
    exports.dealloc(ptr, src.rgba.byteLength);
  }
}

export type WorkerRequest =
  | { id: number; op: 'init'; wasmBytes: ArrayBuffer }
  | { id: number; op: 'detectCorners'; buffer: ArrayBuffer; width: number; height: number }
  | {
      id: number;
      op: 'processPage';
      sourceKey?: string;
      buffer: ArrayBuffer | null;
      srcW: number;
      srcH: number;
      quad: Quad;
      maxDim: number;
      preset: FilterPreset;
      adj: Adjustments;
      rotation: Rotation;
    }
  | {
      id: number;
      op: 'filterPreviews';
      sourceKey?: string;
      buffer: ArrayBuffer | null;
      srcW: number;
      srcH: number;
      quad: Quad;
      maxDim: number;
      rotation: Rotation;
    }
  | { id: number; op: 'exportPdf'; packBuffer: ArrayBuffer }
  | { id: number; op: 'clearCache'; keepKeys?: string[] };

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.op === 'init') {
      void WebAssembly.instantiate(msg.wasmBytes)
        .then((inst) => {
          wasm = inst.instance.exports as unknown as WasmExports;
          self.postMessage({ id: msg.id, ok: true });
        })
        .catch((err) => {
          self.postMessage({
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : 'WASM init failed',
          });
        });
      return;
    }

    if (msg.op === 'clearCache') {
      if (!msg.keepKeys || msg.keepKeys.length === 0) {
        sourceCache.clear();
        warpCache = null;
        presetCache = null;
      } else {
        const keep = new Set(msg.keepKeys);
        for (const key of sourceCache.keys()) {
          if (!keep.has(key)) sourceCache.delete(key);
        }
        if (warpCache && !keep.has(warpCache.key.split('|')[0])) {
          warpCache = null;
          presetCache = null;
        }
      }
      self.postMessage({ id: msg.id, ok: true });
      return;
    }

    const exports = requireWasm();

    if (msg.op === 'detectCorners') {
      const raw = new Uint8Array(msg.buffer);
      const ptr = copyIntoWasm(exports, raw);
      try {
        const status = exports.detect_corners_rgba(ptr, msg.width, msg.height);
        if (status < 0) {
          exports.free_result();
          throw new Error('WASM detect_corners_rgba failed');
        }
        const res = takeWasmResultBytes(exports);
        if (res.data.byteLength !== 32) {
          throw new Error('Unexpected corner buffer size');
        }
        const dv = new DataView(res.data.buffer, res.data.byteOffset, 32);
        const corners: Quad = [
          { x: dv.getFloat32(0, true), y: dv.getFloat32(4, true) },
          { x: dv.getFloat32(8, true), y: dv.getFloat32(12, true) },
          { x: dv.getFloat32(16, true), y: dv.getFloat32(20, true) },
          { x: dv.getFloat32(24, true), y: dv.getFloat32(28, true) },
        ];
        self.postMessage({
          id: msg.id,
          ok: true,
          corners,
          confidence: status === 1 ? 'detected' : 'fallback',
        });
      } finally {
        exports.dealloc(ptr, raw.byteLength);
      }
      return;
    }

    if (msg.op === 'processPage') {
      const src = resolveSourceEntry(msg.sourceKey, msg.buffer, msg.srcW, msg.srcH);
      const warpKey = `${msg.sourceKey ?? ''}|${src.width}x${src.height}|${serializeQuad(msg.quad)}|${msg.maxDim}|${msg.rotation}`;

      let warped: CachedImageBuffer;
      if (msg.sourceKey && warpCache && warpCache.key === warpKey) {
        warped = warpCache;
      } else {
        warped = runWarpAndRotateWasm(exports, src, msg.quad, msg.maxDim, msg.rotation);
        if (msg.sourceKey) {
          warpCache = { key: warpKey, ...warped };
        }
        presetCache = null;
      }

      const presetKey = `${warpKey}|${msg.preset}`;
      const hasAdj =
        msg.adj.brightness !== 0 || msg.adj.contrast !== 0 || msg.adj.sharpness > 0;

      if (msg.sourceKey && presetCache && presetCache.key === presetKey && !hasAdj) {
        const outCopy = presetCache.rgba.slice();
        self.postMessage(
          {
            id: msg.id,
            ok: true,
            width: presetCache.width,
            height: presetCache.height,
            buffer: outCopy.buffer,
          },
          { transfer: [outCopy.buffer] },
        );
        return;
      }

      const needPresetRun = !(msg.sourceKey && presetCache && presetCache.key === presetKey);
      const inputForAdj = needPresetRun ? warped : presetCache!;
      const ptr = copyIntoWasm(exports, inputForAdj.rgba);
      try {
        if (needPresetRun) {
          if (msg.preset !== 'original') {
            const presetOk = exports.apply_preset_rgba(
              ptr,
              inputForAdj.width,
              inputForAdj.height,
              PRESET_TO_CODE[msg.preset],
            );
            if (presetOk !== 1) throw new Error('WASM apply_preset_rgba failed');
          }
          if (msg.sourceKey) {
            const cachedStyled = new Uint8Array(
              exports.memory.buffer,
              ptr,
              inputForAdj.rgba.byteLength,
            ).slice();
            presetCache = {
              key: presetKey,
              rgba: cachedStyled,
              width: inputForAdj.width,
              height: inputForAdj.height,
            };
          }
        }

        if (hasAdj) {
          const adjOk = exports.apply_adjustments_rgba(
            ptr,
            inputForAdj.width,
            inputForAdj.height,
            msg.adj.brightness,
            msg.adj.contrast,
            msg.adj.sharpness,
          );
          if (adjOk !== 1) throw new Error('WASM apply_adjustments_rgba failed');
        }

        const out = new Uint8Array(exports.memory.buffer, ptr, inputForAdj.rgba.byteLength).slice();
        self.postMessage(
          {
            id: msg.id,
            ok: true,
            width: inputForAdj.width,
            height: inputForAdj.height,
            buffer: out.buffer,
          },
          { transfer: [out.buffer] },
        );
      } finally {
        exports.dealloc(ptr, inputForAdj.rgba.byteLength);
      }
      return;
    }

    if (msg.op === 'filterPreviews') {
      const src = resolveSourceEntry(msg.sourceKey, msg.buffer, msg.srcW, msg.srcH);
      const base = runWarpAndRotateWasm(exports, src, msg.quad, msg.maxDim, msg.rotation);
      const ptr = exports.alloc(base.rgba.byteLength);
      if (!ptr) throw new Error('WASM allocation failed');

      const frames: Array<{ preset: FilterPreset; buffer: ArrayBuffer }> = [];
      const transfers: Transferable[] = [];
      try {
        for (const meta of FILTER_META) {
          if (meta.id === 'original') {
            const copy = base.rgba.slice();
            frames.push({ preset: meta.id, buffer: copy.buffer });
            transfers.push(copy.buffer);
            continue;
          }
          new Uint8Array(exports.memory.buffer, ptr, base.rgba.byteLength).set(base.rgba);
          const ok = exports.apply_preset_rgba(
            ptr,
            base.width,
            base.height,
            PRESET_TO_CODE[meta.id],
          );
          if (ok !== 1) throw new Error('WASM filter preview failed');
          const out = new Uint8Array(exports.memory.buffer, ptr, base.rgba.byteLength).slice();
          frames.push({ preset: meta.id, buffer: out.buffer });
          transfers.push(out.buffer);
        }
        self.postMessage(
          {
            id: msg.id,
            ok: true,
            width: base.width,
            height: base.height,
            frames,
          },
          { transfer: transfers },
        );
      } finally {
        exports.dealloc(ptr, base.rgba.byteLength);
      }
      return;
    }

    if (msg.op === 'exportPdf') {
      const pack = new Uint8Array(msg.packBuffer);
      const ptr = copyIntoWasm(exports, pack);
      try {
        const ok = exports.export_pdf_pack(ptr, pack.byteLength);
        if (ok !== 1) {
          exports.free_result();
          throw new Error('WASM export_pdf_pack failed');
        }
        const res = takeWasmResultBytes(exports);
        self.postMessage(
          {
            id: msg.id,
            ok: true,
            buffer: res.data.buffer,
          },
          { transfer: [res.data.buffer] },
        );
      } finally {
        exports.dealloc(ptr, pack.byteLength);
      }
      return;
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

export type { Point };
