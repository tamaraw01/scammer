# Changelog

## 1.7.4

- Use **Retake** to replace the selected page with a camera shot or a photo from your gallery. If you cancel or the photo fails to load, the original page stays in place.
- Smart HD and Deshadow adjust ink brightness across shadows. Smart HD also preserves the centers of thick strokes.
- Auto crop now considers the distance between edges so closely spaced lines of text are less likely to override the paper edges.

## 1.7.3

- Multi-background and shadow-invariant auto-crop selection with inward non-clipped edge safety inset and bilinear outer-rim warping so steep low, top, side, and oblique photos crop cleanly with zero desk border bleed.
- Stabilized 4-anchor 3D perspective aspect-ratio recovery with frame-clipped guards so angled shots recover faithful page proportions while flat or edge-clipped scans preserve original text layout.
- Upgraded Smart HD filter with joint-channel shadow rescue, portrait/face/light-shirt protection (including white-backdrop studio portraits), and subtractive ink chroma gating so shadowed black text stays neutral crisp black while color photos, stamps, and pens remain vivid.
- Instant post-capture/import scan landing directly on the auto-cropped, auto-filtered ready-to-download view (with honest Auto/Manual status chip and one-tap Crop/Filter adjustments), higher 92% default JPEG export quality, and PWA `SKIP_WAITING` update activation.

## 1.7.2

- Refined auto-crop detection for full-bleed digital pages and scans with 1 or 2 edges touching the frame: full-bleed pages now select the full frame (`Auto full page`) instead of falling back to a 6% inward inset, and interior bordered tables or thin printed frames on uniform white pages no longer pull corners inward.
- Improved crop status feedback and mobile edge handling: `#crop-status` now announces updates with `role="status"` and `aria-live="polite"`, distinguishes `Auto full page` from `Auto edges`, disables **Auto** with `aria-busy` while running, and keeps full-frame corner handles clear of viewport edges on small screens.

## 1.7.1

- Upgraded auto-crop edge detection using multi-channel color and log-luminance gradients, morphological text suppression, Hough lines paired with contour segmentation, step-contrast scoring, and sub-pixel edge snapping. Handles perspective skew, shallow tilts, hard shadows, cluttered desks, printed inner borders, low-contrast surfaces, dark cards, small receipts, near-full-frame scans, and partial edge occlusion. Import and **Auto** re-detect now share the same 256px sampling path.
- Reduced local storage and memory footprint: page images are stored as binary IndexedDB blobs deduplicated across duplicated and split pages, thumbnails reuse already-rendered canvases, workspace canvas buffers release when returning home, deleting pages or documents removes unused image blobs immediately, and unused PDF scripting sandbox files are omitted from the web bundle.

## 1.7.0

- Import PDFs as scan pages, one page per PDF page, in order. Mix PDFs with JPG, PNG, and WebP files in one document. Each page can be cropped, rotated, filtered, annotated, and exported. PDF pages start with Original color and a full-frame crop. Encrypted PDFs need to be unlocked first. Imported pages are rasterized, so text is not selectable after export.
- Keep PDF support available offline after the first load. PDF.js loads only when you import a PDF.

## 1.6.1

- On iPhone and iPad, the web app now defaults to **Photos / Share** for a single PNG or JPEG, including a stitched image. Tap **Prepare PNG** or **Prepare JPEG**, then **Open Share Sheet** and **Save Image**. Separate pages still download as a ZIP by default.
- If you cancel sharing, you can retry or choose **Download Instead**. Both use the same image without encoding it again.
- Scammer now blocks a second export while the first runs. Single-image exports also skip an extra copy of the image data.

## 1.6.0

- **Get App** now shows installation steps for your device. On iPhone or iPad, open [Scammer](https://tamaraw01.github.io/scammer/) in Safari and choose **Share > Add to Home Screen**. The unsigned IPA still requires separate signing.
- The web app checks each offline file before activating an update. If a download fails, the previous version remains available. Close all Scammer tabs and windows, then reopen the app to use a pending update.
- Only native apps check GitHub Releases. Android links to the ARM64 APK. Other native builds open the release page.
- Photo imports now encode JPEGs asynchronously where supported. Preview edits reuse pixel buffers and send short image IDs to the worker. The default import limit stays at 1,800 pixels on the longest side, with JPEG quality set to 0.84.
