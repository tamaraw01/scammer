import { describe, expect, it } from 'vitest';
import {
  checkForAppUpdate,
  extractReleaseInfo,
  GITHUB_RELEASES_FALLBACK_URL,
  isNewerVersion,
  parseSemver,
} from '../src/updateChecker';

describe('updateChecker', () => {
  it('parses and compares semantic versions accurately', () => {
    expect(parseSemver('v1.2.0')).toEqual([1, 2, 0]);
    expect(parseSemver('1.10.3')).toEqual([1, 10, 3]);
    expect(parseSemver('invalid')).toBeNull();

    expect(isNewerVersion('v1.2.0', '1.1.0')).toBe(true);
    expect(isNewerVersion('v1.10.0', '1.2.0')).toBe(true);
    expect(isNewerVersion('2.0.0', '1.9.9')).toBe(true);
    expect(isNewerVersion('v1.2.0', '1.2.0')).toBe(false);
    expect(isNewerVersion('v1.1.0', '1.2.0')).toBe(false);
  });

  it('extracts APK download URL cleanly and rejects drafts or untrusted URLs', () => {
    const info = extractReleaseInfo({
      tag_name: 'v1.3.0',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/tamaraw01/scammer/releases/tag/v1.3.0',
      assets: [
        {
          name: 'checksums.txt',
          browser_download_url: 'https://github.com/tamaraw01/scammer/releases/download/v1.3.0/checksums.txt',
        },
        {
          name: 'scammer-android-arm64.apk',
          browser_download_url:
            'https://github.com/tamaraw01/scammer/releases/download/v1.3.0/scammer-android-arm64.apk',
        },
        {
          name: 'scammer-ios-unsigned.ipa',
          browser_download_url:
            'https://github.com/tamaraw01/scammer/releases/download/v1.3.0/scammer-ios-unsigned.ipa',
        },
      ],
    });
    expect(info).toEqual({
      tagName: 'v1.3.0',
      version: '1.3.0',
      releaseUrl: 'https://github.com/tamaraw01/scammer/releases/tag/v1.3.0',
      apkUrl:
        'https://github.com/tamaraw01/scammer/releases/download/v1.3.0/scammer-android-arm64.apk',
      ipaUrl:
        'https://github.com/tamaraw01/scammer/releases/download/v1.3.0/scammer-ios-unsigned.ipa',
    });

    const fallbackUntrusted = extractReleaseInfo({
      tag_name: 'v1.3.0',
      html_url: 'https://evil.example/release',
      assets: [
        {
          name: 'scammer.apk',
          browser_download_url: 'https://evil.example/evil.apk',
        },
      ],
    });
    expect(fallbackUntrusted?.releaseUrl).toBe(GITHUB_RELEASES_FALLBACK_URL);
    expect(fallbackUntrusted?.apkUrl).toBe(GITHUB_RELEASES_FALLBACK_URL);
    expect(fallbackUntrusted?.ipaUrl).toBe(GITHUB_RELEASES_FALLBACK_URL);

    expect(extractReleaseInfo({ tag_name: 'v2.0.0', draft: true })).toBeNull();
    expect(extractReleaseInfo({ tag_name: 'v2.0.0', prerelease: true })).toBeNull();
  });

  it('reports update-available, up-to-date, and HTTP errors cleanly', async () => {
    const newerFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.5.0',
          html_url: 'https://github.com/tamaraw01/scammer/releases/tag/v1.5.0',
          assets: [
            {
              name: 'scammer-android-arm64.apk',
              browser_download_url:
                'https://github.com/tamaraw01/scammer/releases/download/v1.5.0/scammer-android-arm64.apk',
            },
          ],
        }),
        { status: 200 },
      );

    const resNew = await checkForAppUpdate({ currentVersion: '1.2.0', fetchImpl: newerFetch });
    expect(resNew.status).toBe('update-available');
    if (resNew.status === 'update-available') {
      expect(resNew.release.version).toBe('1.5.0');
      expect(resNew.release.apkUrl).toContain('scammer-android-arm64.apk');
    }

    const sameFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/tamaraw01/scammer/releases/tag/v1.2.0',
        }),
        { status: 200 },
      );

    const resSame = await checkForAppUpdate({ currentVersion: '1.2.0', fetchImpl: sameFetch });
    expect(resSame).toEqual({
      status: 'up-to-date',
      currentVersion: '1.2.0',
      latestVersion: '1.2.0',
    });

    const errFetch: typeof fetch = async () => new Response('Server error', { status: 503 });
    const resErr = await checkForAppUpdate({ currentVersion: '1.2.0', fetchImpl: errFetch });
    expect(resErr.status).toBe('error');
  });
});
