export interface Point {
  x: number;
  y: number;
}

export type Quad = [Point, Point, Point, Point];

export type FilterPreset =
  | 'original'
  | 'smart_hd'
  | 'enhance'
  | 'brighten'
  | 'deshadow'
  | 'grayscale'
  | 'bw'
  | 'ink_save'
  | 'sharpen';

export interface FilterMeta {
  id: FilterPreset;
  label: string;
  description: string;
}

export const FILTER_META: readonly FilterMeta[] = [
  { id: 'original', label: 'Asli', description: 'Warna asli tanpa pemrosesan filter' },
  { id: 'smart_hd', label: 'Smart HD', description: 'Ratakan cahaya latar dan pertegas teks' },
  { id: 'enhance', label: 'Magic Enhance', description: 'Tingkatkan kontras dan kecerahan warna' },
  { id: 'brighten', label: 'Cerahkan', description: 'Angkat detail dari foto yang redup' },
  { id: 'deshadow', label: 'Hapus Bayangan', description: 'Hilangkan bayangan miring pada kertas' },
  { id: 'grayscale', label: 'Abu-Abu', description: 'Konversi monokrom bernada halus' },
  { id: 'bw', label: 'Hitam & Putih', description: 'Biner kontras tinggi untuk teks cetak' },
  { id: 'ink_save', label: 'Hemat Tinta', description: 'Putihkan latar dan lunakkan tinta hitam' },
  { id: 'sharpen', label: 'Tajamkan', description: 'Perjelas tepi huruf dan garis tipis' },
];

export interface Adjustments {
  brightness: number;
  contrast: number;
  sharpness: number;
}

export const DEFAULT_ADJUSTMENTS: Adjustments = {
  brightness: 0,
  contrast: 0,
  sharpness: 0,
};

export type Rotation = 0 | 90 | 180 | 270;

export type WorkspaceMode = 'crop' | 'filter' | 'annotate';

export type AnnotationTool = 'redact' | 'ink' | 'text';

export interface RedactAnnotation {
  id: string;
  kind: 'redact';
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

export interface InkAnnotation {
  id: string;
  kind: 'ink';
  points: Point[];
  strokeWidth: number;
  color: string;
}

export interface TextAnnotation {
  id: string;
  kind: 'text';
  x: number;
  y: number;
  text: string;
  fontSize: number;
  color: string;
}

export type AnnotationItem = RedactAnnotation | InkAnnotation | TextAnnotation;

export interface ScanPage {
  id: string;
  name: string;
  sourceDataUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  corners: Quad;
  detectionConfidence: 'detected' | 'fallback';
  preset: FilterPreset;
  adjustments: Adjustments;
  rotation: Rotation;
  annotations: AnnotationItem[];
  thumbnailDataUrl?: string;
}

export type PdfPageSize = 'auto' | 'a4' | 'letter';
export type PdfOrientation = 'auto' | 'portrait' | 'landscape';

export interface PdfExportOptions {
  filename: string;
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  marginPt: 0 | 18 | 36;
  jpegQuality: number;
  watermarkEnabled: boolean;
  watermarkText: string;
  watermarkOpacity: number;
  watermarkTiled: boolean;
}

export const DEFAULT_PDF_OPTIONS: PdfExportOptions = {
  filename: 'dokumen-pindai.pdf',
  pageSize: 'a4',
  orientation: 'auto',
  marginPt: 18,
  jpegQuality: 0.88,
  watermarkEnabled: false,
  watermarkText: 'SALINAN',
  watermarkOpacity: 0.18,
  watermarkTiled: false,
};

export type AppTheme = 'light' | 'dark';
