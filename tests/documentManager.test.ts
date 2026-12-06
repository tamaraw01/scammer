import { describe, expect, it } from 'vitest';
import { DocumentManager } from '../src/documentManager';
import { createInsetQuad } from '../src/geometry';
import { DEFAULT_ADJUSTMENTS, type ScanPage } from '../src/types';

function makePage(id: string): ScanPage {
  return {
    id,
    name: `Page ${id}`,
    sourceDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    sourceWidth: 600,
    sourceHeight: 800,
    corners: createInsetQuad(0.05),
    detectionConfidence: 'detected',
    preset: 'smart_hd',
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    rotation: 0,
    annotations: [],
  };
}

describe('DocumentManager', () => {
  it('manages page additions, duplication, reordering, and deletion', () => {
    const dm = new DocumentManager();
    dm.addPages([makePage('p1'), makePage('p2')]);
    expect(dm.getSnapshot().pages.length).toBe(2);
    expect(dm.getSnapshot().activePageId).toBe('p2');

    dm.movePage('p2', -1);
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p2', 'p1']);

    let seq = 1;
    const dupId = dm.duplicatePage('p2', () => `dup-${seq++}`);
    expect(dupId).toBe('dup-1');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p2', 'dup-1', 'p1']);

    dm.deletePage('dup-1');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(dm.getSnapshot().activePageId).toBe('p1');
  });

  it('rotates, splits book spreads, applies filters globally, and undoes annotations', () => {
    const dm = new DocumentManager();
    dm.addPages([makePage('p1')]);

    dm.rotatePage('p1', -90);
    expect(dm.getActivePage()?.rotation).toBe(270);
    dm.rotatePage('p1', 90);
    expect(dm.getActivePage()?.rotation).toBe(0);

    dm.splitPageAsBook('p1', () => 'p1-right');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p1', 'p1-right']);

    dm.updatePage('p1', () => ({ adjustments: { brightness: 12, contrast: 8, sharpness: 25 } }));
    dm.applyFilterToAll('bw');
    expect(dm.getSnapshot().pages.every((p) => p.preset === 'bw')).toBe(true);
    expect(dm.getSnapshot().pages[1].adjustments.brightness).toBe(12);

    dm.addAnnotation('p1', {
      id: 'a1',
      kind: 'redact',
      x: 0.1,
      y: 0.1,
      width: 0.2,
      height: 0.1,
      color: '#181A1B',
    });
    dm.addAnnotation('p1', {
      id: 'a2',
      kind: 'text',
      x: 0.3,
      y: 0.3,
      text: 'OK',
      fontSize: 20,
      color: '#0D6A62',
    });
    expect(dm.getActivePage()?.annotations.length).toBe(2);
    dm.undoAnnotation('p1');
    expect(dm.getActivePage()?.annotations.length).toBe(1);
    dm.clearAnnotations('p1');
    expect(dm.getActivePage()?.annotations.length).toBe(0);
  });

  it('tracks non-destructive home navigation, resume, and full session reset', () => {
    const dm = new DocumentManager();
    expect(dm.getSnapshot().view).toBe('home');

    dm.addPages([makePage('p1'), makePage('p2')]);
    expect(dm.getSnapshot().view).toBe('workspace');
    expect(dm.getSnapshot().pages.length).toBe(2);

    dm.goHome();
    expect(dm.getSnapshot().view).toBe('home');
    expect(dm.getSnapshot().pages.length).toBe(2);

    dm.openWorkspace();
    expect(dm.getSnapshot().view).toBe('workspace');

    dm.resetWorkspace();
    expect(dm.getSnapshot().view).toBe('home');
    expect(dm.getSnapshot().pages.length).toBe(0);
    expect(dm.getSnapshot().activePageId).toBeNull();
    expect(dm.getSnapshot().documentTitle).toBe('Scanned Document');
  });

  it('updates inline text annotations without affecting siblings', () => {
    const dm = new DocumentManager();
    dm.addPages([makePage('p1')]);
    dm.addAnnotation('p1', {
      id: 't1',
      kind: 'text',
      x: 0.2,
      y: 0.3,
      text: 'Initial',
      fontSize: 22,
      color: '#181A19',
    });
    dm.addAnnotation('p1', {
      id: 'r1',
      kind: 'redact',
      x: 0.1,
      y: 0.1,
      width: 0.2,
      height: 0.1,
      color: '#181A19',
    });

    dm.updateAnnotation('p1', 't1', (item) =>
      item.kind === 'text'
        ? { ...item, x: 0.45, y: 0.55, text: 'Line 1\nLine 2', color: '#B82218', fontSize: 32 }
        : item,
    );

    const anns = dm.getActivePage()?.annotations ?? [];
    expect(anns.length).toBe(2);
    expect(anns[0]).toEqual({
      id: 't1',
      kind: 'text',
      x: 0.45,
      y: 0.55,
      text: 'Line 1\nLine 2',
      color: '#B82218',
      fontSize: 32,
    });
    expect(anns[1].kind).toBe('redact');
  });

  it('starts fresh documents and opens saved documents with isolated pages and ids', () => {
    const dm = new DocumentManager();
    dm.startNewDocument('doc-1', [makePage('p1')], 'May Invoice');
    expect(dm.getSnapshot().documentId).toBe('doc-1');
    expect(dm.getSnapshot().documentTitle).toBe('May Invoice');
    expect(dm.getSnapshot().view).toBe('workspace');

    dm.goHome();
    dm.startNewDocument('doc-2', [makePage('p2'), makePage('p3')], 'Lease Agreement');
    expect(dm.getSnapshot().documentId).toBe('doc-2');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p2', 'p3']);

    dm.openDocument({
      id: 'doc-1',
      title: 'May Invoice',
      pages: [makePage('p1')],
      activePageId: 'p1',
    });
    expect(dm.getSnapshot().documentId).toBe('doc-1');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p1']);
    expect(dm.getSnapshot().mode).toBe('crop');
  });

  it('preserves empty and intermediate whitespace strings while editing document title', () => {
    const dm = new DocumentManager();
    dm.startNewDocument('doc-1', [makePage('p1')], 'Original');
    dm.setDocumentTitle('');
    expect(dm.getSnapshot().documentTitle).toBe('');

    dm.setDocumentTitle('Tax 2026 ');
    expect(dm.getSnapshot().documentTitle).toBe('Tax 2026 ');
  });
});
