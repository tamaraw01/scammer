import { describe, expect, it } from 'vitest';
import { DocumentManager } from '../src/documentManager';
import { createInsetQuad } from '../src/geometry';
import { DEFAULT_ADJUSTMENTS, type ScanPage } from '../src/types';

function makePage(id: string): ScanPage {
  return {
    id,
    name: `Page ${id}`,
    sourceId: id,
    source: new Blob([id], { type: 'image/png' }),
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

  it('replaces only the targeted page and rejects stale retakes', () => {
    const dm = new DocumentManager();
    dm.startNewDocument('doc', [makePage('first'), makePage('old'), makePage('last')], 'Invoice');
    dm.selectPage('old');
    dm.rotatePage('old', 90);
    dm.setCompareOriginal(true);
    const before = dm.getSnapshot();
    expect(dm.replaceActivePage('first', makePage('wrong'))).toBe(false);
    expect(dm.getSnapshot()).toEqual(before);
    const replacement = makePage('new');
    expect(dm.replaceActivePage('old', replacement)).toBe(true);
    const after = dm.getSnapshot();
    expect(after.pages).toEqual([before.pages[0], replacement, before.pages[2]]);
    expect(after.activePageId).toBe('new');
    expect(after.documentId).toBe('doc');
    expect(after.documentTitle).toBe('Invoice');
    expect(after.contentVersion).toBe(before.contentVersion + 1);
    expect(after.compareOriginal).toBe(false);
    dm.goHome();
    expect(dm.replaceActivePage('new', makePage('late'))).toBe(false);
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
    expect(dm.getSnapshot().mode).toBe('filter');

    dm.openDocument({
      id: 'doc-1',
      title: 'May Invoice',
      pages: [makePage('p1')],
      activePageId: 'p1',
    });
    expect(dm.getSnapshot().documentId).toBe('doc-1');
    expect(dm.getSnapshot().pages.map((p) => p.id)).toEqual(['p1']);
    expect(dm.getSnapshot().mode).toBe('filter');
  });

  it('preserves empty and intermediate whitespace strings while editing document title', () => {
    const dm = new DocumentManager();
    dm.startNewDocument('doc-1', [makePage('p1')], 'Original');
    dm.setDocumentTitle('');
    expect(dm.getSnapshot().documentTitle).toBe('');

    dm.setDocumentTitle('Tax 2026 ');
    expect(dm.getSnapshot().documentTitle).toBe('Tax 2026 ');
  });

  it('rotates annotations with the page and splits rotated book spreads visually', () => {
    const dm = new DocumentManager();
    const page = makePage('p1');
    page.rotation = 90;
    dm.addPages([page]);

    dm.addAnnotation('p1', {
      id: 'r1',
      kind: 'redact',
      x: 0.2,
      y: 0.1,
      width: 0.2,
      height: 0.1,
      color: '#181A19',
    });
    dm.addAnnotation('p1', {
      id: 'i1',
      kind: 'ink',
      points: [
        { x: 0.2, y: 0.3 },
        { x: 0.4, y: 0.3 },
      ],
      strokeWidth: 4,
      color: '#B82218',
    });
    dm.addAnnotation('p1', {
      id: 't1',
      kind: 'text',
      x: 0.25,
      y: 0.4,
      text: 'Note',
      fontSize: 20,
      color: '#181A19',
    });

    dm.rotatePage('p1', 90);
    const at180 = dm.getActivePage()!;
    expect(at180.rotation).toBe(180);
    expect(at180.annotations[0]).toMatchObject({ kind: 'redact' });
    const red = at180.annotations[0];
    if (red.kind === 'redact') {
      expect(red.x).toBeCloseTo(0.8, 5);
      expect(red.y).toBeCloseTo(0.2, 5);
      expect(red.width).toBeCloseTo(0.1, 5);
      expect(red.height).toBeCloseTo(0.2, 5);
    }

    dm.rotatePage('p1', -90);
    const back = dm.getActivePage()!;
    expect(back.rotation).toBe(90);
    const redBack = back.annotations[0];
    if (redBack.kind === 'redact') {
      expect(redBack.x).toBeCloseTo(0.2, 5);
      expect(redBack.y).toBeCloseTo(0.1, 5);
      expect(redBack.width).toBeCloseTo(0.2, 5);
      expect(redBack.height).toBeCloseTo(0.1, 5);
    }

    dm.splitPageAsBook('p1', () => 'p1-right');
    const [leftPage, rightPage] = dm.getSnapshot().pages;
    expect(leftPage.corners[0].y).toBeCloseTo(0.5, 5);
    expect(rightPage.corners[3].y).toBeCloseTo(0.5, 5);
  });

  it('increments contentVersion only on document edits, not UI-only transitions', () => {
    const dm = new DocumentManager();
    const v0 = dm.getSnapshot().contentVersion;

    dm.setTheme('dark');
    dm.setLoading('Loading...');
    dm.setLoading(null);
    dm.setError('Oops');
    dm.setError(null);
    expect(dm.getSnapshot().contentVersion).toBe(v0);

    dm.startNewDocument('doc-ver', [makePage('p1')], 'Contract');
    const v1 = dm.getSnapshot().contentVersion;
    expect(v1).toBeGreaterThan(v0);

    dm.setMode('filter');
    dm.setCompareOriginal(true);
    dm.goHome();
    dm.openWorkspace();
    expect(dm.getSnapshot().contentVersion).toBe(v1);

    dm.setDocumentTitle('Contract v2');
    expect(dm.getSnapshot().contentVersion).toBeGreaterThan(v1);
  });
});
