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
  { id: 'original', label: 'Asli', description: 'Warna asli' },
  { id: 'smart_hd', label: 'Smart HD', description: 'Latar bersih & teks tegas' },
  { id: 'enhance', label: 'Enhance', description: 'Kontras & warna hidup' },
  { id: 'brighten', label: 'Cerahkan', description: 'Terangkan foto redup' },
  { id: 'deshadow', label: 'Bayangan', description: 'Hilangkan bayangan' },
  { id: 'grayscale', label: 'Abu-Abu', description: 'Monokrom halus' },
  { id: 'bw', label: 'B&W', description: 'Hitam putih biner' },
  { id: 'ink_save', label: 'Tinta', description: 'Hemat tinta cetak' },
  { id: 'sharpen', label: 'Tajam', description: 'Perjelas tepi huruf' },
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
export type ExportFormat = 'pdf' | 'jpeg' | 'png' | 'webp';
export type ImageExportFormat = 'jpeg' | 'png' | 'webp';
export type ImageExportScope = 'active' | 'zip' | 'long';

export interface WatermarkOptions {
  watermarkEnabled: boolean;
  watermarkText: string;
  watermarkOpacity: number;
  watermarkTiled: boolean;
}

export interface PdfExportOptions extends WatermarkOptions {
  filename: string;
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  marginPt: 0 | 18 | 36;
  jpegQuality: number;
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
