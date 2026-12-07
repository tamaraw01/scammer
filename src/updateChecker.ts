import { isTauriRuntime } from './rustEngine';

declare const __APP_VERSION__: string | undefined;

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '1.5.3';
export const GITHUB_LATEST_RELEASE_API =
  'https://api.github.com/repos/tamaraw01/scammer/releases/latest';
export const GITHUB_RELEASES_FALLBACK_URL =
  'https://github.com/tamaraw01/scammer/releases/latest';

const DISMISSED_KEY = 'scammer-dismissed-update-v1';

export interface ReleaseUpdateInfo {
  tagName: string;
  version: string;
  releaseUrl: string;
  apkUrl: string;
  ipaUrl: string;
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export type UpdateCheckResult =
  | { status: 'update-available'; currentVersion: string; release: ReleaseUpdateInfo }
  | { status: 'up-to-date'; currentVersion: string; latestVersion: string }
  | { status: 'offline' }
  | { status: 'error'; message: string };

export function parseSemver(raw: string): [number, number, number] | null {
  const match = raw.trim().match(/^[vV]?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const cand = parseSemver(candidate);
  const curr = parseSemver(current);
  if (!cand || !curr) return false;
  for (let i = 0; i < 3; i++) {
    if (cand[i] > curr[i]) return true;
    if (cand[i] < curr[i]) return false;
  }
  return false;
}

function isSafeRepoUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://github.com/tamaraw01/scammer/');
}

export function extractReleaseInfo(payload: unknown): ReleaseUpdateInfo | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.draft === true || record.prerelease === true) return null;

  const rawTag = typeof record.tag_name === 'string' ? record.tag_name.trim() : '';
  const parsed = parseSemver(rawTag);
  if (!parsed) return null;

  const version = parsed.join('.');
  const tagName = rawTag.startsWith('v') || rawTag.startsWith('V') ? `v${version}` : `v${version}`;
  const releaseUrl = isSafeRepoUrl(record.html_url)
    ? record.html_url
    : GITHUB_RELEASES_FALLBACK_URL;

  let apkUrl = releaseUrl;
  let ipaUrl = releaseUrl;
  if (Array.isArray(record.assets)) {
    for (const entry of record.assets) {
      if (!entry || typeof entry !== 'object') continue;
      const asset = entry as Record<string, unknown>;
      const name = typeof asset.name === 'string' ? asset.name : '';
      if (!isSafeRepoUrl(asset.browser_download_url)) continue;
      if (/\.apk$/i.test(name)) {
        apkUrl = asset.browser_download_url;
      } else if (/\.ipa$/i.test(name)) {
        ipaUrl = asset.browser_download_url;
      }
    }
  }

  return {
    tagName,
    version,
    releaseUrl,
    apkUrl,
    ipaUrl,
  };
}

export function getDismissedUpdateVersion(): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(DISMISSED_KEY) : null;
  } catch {
    return null;
  }
}

export function setDismissedUpdateVersion(version: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(DISMISSED_KEY, version);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function shouldAutoCheckUpdates(): boolean {
  if (isTauriRuntime()) return true;
  if (typeof window === 'undefined' || !window.location) return false;
  return window.location.hostname === 'tamaraw01.github.io';
}

export async function checkForAppUpdate(options?: {
  currentVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<UpdateCheckResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'offline' };
  }

  const fetchFn = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) {
    return { status: 'error', message: 'Fetch API unavailable.' };
  }

  const currentVersion = options?.currentVersion ?? APP_VERSION;
  const timeoutMs = options?.timeoutMs ?? 6000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null;

  try {
    const res = await fetchFn(GITHUB_LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller?.signal,
    });
    if (!res.ok) {
      return { status: 'error', message: `HTTP ${res.status}` };
    }
    const json: unknown = await res.json();
    const release = extractReleaseInfo(json);
    if (!release) {
      return { status: 'error', message: 'Invalid release payload.' };
    }
    if (isNewerVersion(release.version, currentVersion)) {
      return { status: 'update-available', currentVersion, release };
    }
    return { status: 'up-to-date', currentVersion, latestVersion: release.version };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not check for updates.',
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
