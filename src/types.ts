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
  { id: 'original', label: 'Original', description: 'Original color' },
  { id: 'smart_hd', label: 'Smart HD', description: 'Clean paper and crisp text' },
  { id: 'enhance', label: 'Enhance', description: 'Vivid contrast and color' },
  { id: 'brighten', label: 'Brighten', description: 'Lift dim photos' },
  { id: 'deshadow', label: 'Deshadow', description: 'Remove paper shadows' },
  { id: 'grayscale', label: 'Grayscale', description: 'Smooth monochrome' },
  { id: 'bw', label: 'B&W', description: 'Binary black and white' },
  { id: 'ink_save', label: 'Ink Save', description: 'Lighter print density' },
  { id: 'sharpen', label: 'Sharpen', description: 'Crisp letter edges' },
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
  sourceId: string;
  source: Blob;
  sourceWidth: number;
  sourceHeight: number;
  corners: Quad;
  detectionConfidence: 'detected' | 'fallback';
  cropSource?: 'auto' | 'manual' | 'full';
  preset: FilterPreset;
  adjustments: Adjustments;
  rotation: Rotation;
  annotations: AnnotationItem[];
  thumbnailDataUrl?: string;
}

export type PdfPageSize =
  | 'auto'
  | 'a4'
  | 'f4'
  | 'letter'
  | 'legal'
  | 'a3'
  | 'a5'
  | 'a6'
  | 'b5'
  | 'executive'
  | 'photo_4x6'
  | 'square';
export type ExportPageSize = PdfPageSize;
export type PdfOrientation = 'auto' | 'portrait' | 'landscape';
export type ExportFormat = 'pdf' | 'jpeg' | 'png' | 'webp';
export type ImageExportFormat = 'jpeg' | 'png' | 'webp';
export type PdfExportScope = 'all' | 'active' | 'custom';
export type ImageExportScope = 'active' | 'zip' | 'long' | 'custom';
export type ExportScope = PdfExportScope | ImageExportScope;

export interface ExportLayoutOptions {
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  marginPt: number;
}

export interface WatermarkOptions {
  watermarkEnabled: boolean;
  watermarkText: string;
  watermarkOpacity: number;
  watermarkTiled: boolean;
}

export interface PdfExportOptions extends WatermarkOptions, ExportLayoutOptions {
  filename: string;
  jpegQuality: number;
}

export const DEFAULT_PDF_OPTIONS: PdfExportOptions = {
  filename: 'scanned-document.pdf',
  pageSize: 'auto',
  orientation: 'auto',
  marginPt: 0,
  jpegQuality: 0.92,
  watermarkEnabled: false,
  watermarkText: 'COPY',
  watermarkOpacity: 0.18,
  watermarkTiled: false,
};

export type AppTheme = 'light' | 'dark';
