# Changelog

## 1.6.0

- **Get App** now shows installation steps for your device. On iPhone or iPad, open [Scammer](https://tamaraw01.github.io/scammer/) in Safari and choose **Share > Add to Home Screen**. The unsigned IPA still requires separate signing.
- The web app checks each offline file before activating an update. If a download fails, the previous version remains available. Close all Scammer tabs and windows, then reopen the app to use a pending update.
- Only native apps check GitHub Releases. Android links to the ARM64 APK. Other native builds open the release page.
- Photo imports now encode JPEGs asynchronously where supported. Preview edits reuse pixel buffers and send short image IDs to the worker. The default import limit stays at 1,800 pixels on the longest side, with JPEG quality set to 0.84.
