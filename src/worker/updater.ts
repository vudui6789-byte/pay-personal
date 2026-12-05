import type { SystemVersionStatus } from '../shared/types';
import {
  APP_VERSION,
  isNewerSemver,
  normalizeUpstreamRepo,
  parseSemver,
} from '../shared/version';
import { readResponseBytesBounded } from './catalog-fetcher';
import type { Env } from './env';

const VERSION_CACHE_TTL_SEC = 1800; // 30 minutes
const MAX_GITHUB_JSON_BYTES = 128 * 1024;

interface GitHubLatestRelease {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
}

function getEdgeCache(): Cache | undefined {
  return typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
}

function sanitizeReleaseUrl(rawUrl: unknown, repo: string): string {
  const defaultUrl = `https://github.com/${repo}/releases`;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return defaultUrl;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      return defaultUrl;
    }
    if (parsed.username || parsed.password) {
      return defaultUrl;
    }
    const expectedPrefix = `/${repo.toLowerCase()}/releases`;
    const lowerPath = parsed.pathname.toLowerCase();
    if (lowerPath === expectedPrefix || lowerPath.startsWith(`${expectedPrefix}/`)) {
      return parsed.toString();
    }
  } catch {
    // fall through
  }
  return defaultUrl;
}

function sanitizeReleaseNotes(rawBody: unknown): string | null {
  if (typeof rawBody !== 'string') return null;
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  return trimmed.length > 2000 ? `${trimmed.slice(0, 1997)}...` : trimmed;
}

function normalizeVersionLabel(rawTag: unknown): string | null {
  if (typeof rawTag !== 'string') return null;
  const parsed = parseSemver(rawTag);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease ? `${base}-${parsed.prerelease}` : base;
}

async function fetchJsonSafely<T>(url: string): Promise<{ status: number; ok: boolean; data: T | null }> {
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `PayPersonal-Updater/${APP_VERSION}`,
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return { status: res.status, ok: false, data: null };
  }
  const bytes = await readResponseBytesBounded(
    res,
    MAX_GITHUB_JSON_BYTES,
    'Phản hồi phiên bản từ GitHub vượt quá 128KB',
  );
  return {
    status: res.status,
    ok: true,
    data: JSON.parse(new TextDecoder().decode(bytes)) as T,
  };
}

export async function checkSystemVersion(params: {
  env: Env;
  force?: boolean;
  ctx?: ExecutionContext;
}): Promise<SystemVersionStatus> {
  const repo = normalizeUpstreamRepo(params.env.UPSTREAM_REPO);
  const defaultReleaseUrl = `https://github.com/${repo}/releases`;
  const edgeCache = getEdgeCache();
  const cacheKey = edgeCache
    ? new Request(`https://version-cache.pay-personal.local/v1/${encodeURIComponent(repo)}`)
    : undefined;

  if (!params.force && edgeCache && cacheKey) {
    try {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        const cachedPayload = (await hit.json()) as SystemVersionStatus;
        return {
          ...cachedPayload,
          current_version: APP_VERSION,
          update_available: isNewerSemver(APP_VERSION, cachedPayload.latest_version),
          cached: true,
        };
      }
    } catch {
      // ignore cache read failures and continue to upstream
    }
  }

  const nowIso = new Date().toISOString();
  let statusPayload: SystemVersionStatus | null = null;
  let shouldCache = false;

  try {
    const releaseRes = await fetchJsonSafely<GitHubLatestRelease>(
      `https://api.github.com/repos/${repo}/releases/latest`,
    );
    if (releaseRes.ok && releaseRes.data) {
      const rel = releaseRes.data;
      const isHidden = Boolean(rel.draft) || Boolean(rel.prerelease);
      const parsedVer = !isHidden ? normalizeVersionLabel(rel.tag_name) : null;
      if (parsedVer) {
        statusPayload = {
          current_version: APP_VERSION,
          latest_version: parsedVer,
          update_available: isNewerSemver(APP_VERSION, parsedVer),
          upstream_repo: repo,
          release_url: sanitizeReleaseUrl(rel.html_url, repo),
          release_name: typeof rel.name === 'string' && rel.name.trim() ? rel.name.trim() : `v${parsedVer}`,
          release_notes: sanitizeReleaseNotes(rel.body),
          published_at: typeof rel.published_at === 'string' ? rel.published_at : null,
          checked_at: nowIso,
          cached: false,
          source: 'github_release',
        };
        shouldCache = true;
      }
    } else if (releaseRes.status === 404) {
      const pkgRes = await fetchJsonSafely<{ version?: unknown }>(
        `https://raw.githubusercontent.com/${repo}/main/package.json`,
      );
      if (pkgRes.ok && pkgRes.data) {
        const pkgVer = normalizeVersionLabel(pkgRes.data.version);
        if (pkgVer) {
          statusPayload = {
            current_version: APP_VERSION,
            latest_version: pkgVer,
            update_available: isNewerSemver(APP_VERSION, pkgVer),
            upstream_repo: repo,
            release_url: defaultReleaseUrl,
            release_name: `Pay Personal v${pkgVer}`,
            release_notes: null,
            published_at: null,
            checked_at: nowIso,
            cached: false,
            source: 'github_package_json',
          };
          shouldCache = true;
        }
      }
    } else {
      statusPayload = {
        current_version: APP_VERSION,
        latest_version: APP_VERSION,
        update_available: false,
        upstream_repo: repo,
        release_url: defaultReleaseUrl,
        release_name: null,
        release_notes: null,
        published_at: null,
        checked_at: nowIso,
        cached: false,
        source: 'fallback',
        check_error: `GitHub API trả về HTTP ${releaseRes.status}`,
      };
    }
  } catch (err) {
    statusPayload = {
      current_version: APP_VERSION,
      latest_version: APP_VERSION,
      update_available: false,
      upstream_repo: repo,
      release_url: defaultReleaseUrl,
      release_name: null,
      release_notes: null,
      published_at: null,
      checked_at: nowIso,
      cached: false,
      source: 'fallback',
      check_error: err instanceof Error ? err.message : 'Không kết nối được GitHub để kiểm tra phiên bản',
    };
  }

  if (!statusPayload) {
    statusPayload = {
      current_version: APP_VERSION,
      latest_version: APP_VERSION,
      update_available: false,
      upstream_repo: repo,
      release_url: defaultReleaseUrl,
      release_name: null,
      release_notes: null,
      published_at: null,
      checked_at: nowIso,
      cached: false,
      source: 'fallback',
      check_error: 'Không đọc được thông tin phiên bản hợp lệ từ GitHub',
    };
  }

  if (shouldCache && edgeCache && cacheKey) {
    const cacheResponse = new Response(JSON.stringify(statusPayload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${VERSION_CACHE_TTL_SEC}`,
      },
    });
    const putPromise = edgeCache.put(cacheKey, cacheResponse).catch(() => {});
    if (params.ctx?.waitUntil) params.ctx.waitUntil(putPromise);
    else await putPromise;
  }

  return statusPayload;
}
