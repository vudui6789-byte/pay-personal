import { readResponseBytesBounded } from './catalog-fetcher';
import type { Env } from './env';

export interface AccessJwk extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_UPSTREAM_AUTH_BYTES = 64 * 1024;
const RSA_KEY_CACHE_MAX = 64;
const decoder = new TextDecoder();
const jwksCache = new Map<string, { fetchedAt: number; keys: AccessJwk[] }>();
const rsaVerifyKeyCache = new Map<string, CryptoKey>();
let googleJwksCache: { fetchedAt: number; keys: AccessJwk[] } | null = null;

async function readJsonBounded<T>(resp: Response, label: string): Promise<T> {
  const bytes = await readResponseBytesBounded(
    resp,
    MAX_UPSTREAM_AUTH_BYTES,
    `${label} response exceeded 64KB limit`,
  );
  return JSON.parse(decoder.decode(bytes)) as T;
}

async function getCachedRsaVerifyKey(jwk: AccessJwk): Promise<CryptoKey> {
  const cacheKey = JSON.stringify(jwk);
  const cached = rsaVerifyKeyCache.get(cacheKey);
  if (cached) return cached;

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  if (!rsaVerifyKeyCache.has(cacheKey)) {
    if (rsaVerifyKeyCache.size >= RSA_KEY_CACHE_MAX) {
      const oldest = rsaVerifyKeyCache.keys().next().value;
      if (oldest !== undefined) rsaVerifyKeyCache.delete(oldest);
    }
    rsaVerifyKeyCache.set(cacheKey, cryptoKey);
  }
  return cryptoKey;
}

export function normalizeTeamDomain(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  if (!cleaned) return '';
  const host = cleaned.includes('.') ? cleaned : `${cleaned}.cloudflareaccess.com`;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) {
    return '';
  }
  return host;
}

function decodeBase64UrlBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeBase64UrlJson<T = Record<string, unknown>>(input: string): T | null {
  try {
    const bytes = decodeBase64UrlBytes(input);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

async function fetchAccessJwks(teamHost: string): Promise<AccessJwk[]> {
  const cached = jwksCache.get(teamHost);
  if (cached && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }

  const resp = await fetch(`https://${teamHost}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    throw new Error(`Access certs HTTP ${resp.status}`);
  }
  const data = await readJsonBounded<{ keys?: AccessJwk[] }>(resp, 'Access certs');
  const keys = Array.isArray(data.keys) ? data.keys : [];
  jwksCache.set(teamHost, { fetchedAt: Date.now(), keys });
  return keys;
}

async function verifyRs256JwtSignature(
  parts: string[],
  candidateKeys: AccessJwk[],
): Promise<boolean> {
  if (candidateKeys.length === 0) return false;
  const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sigBytes = decodeBase64UrlBytes(parts[2]);

  for (const jwk of candidateKeys) {
    if (jwk.alg && jwk.alg !== 'RS256') continue;
    try {
      const cryptoKey = await getCachedRsaVerifyKey(jwk);
      const valid = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        cryptoKey,
        sigBytes,
        signedBytes,
      );
      if (valid) return true;
    } catch {
      // try next matching key
    }
  }
  return false;
}

async function fetchGoogleJwks(
  forceRefresh: boolean,
  fetchFn: typeof fetch,
): Promise<{ keys: AccessJwk[]; fromCache: boolean }> {
  if (!forceRefresh && googleJwksCache && Date.now() - googleJwksCache.fetchedAt < GOOGLE_JWKS_CACHE_TTL_MS) {
    return { keys: googleJwksCache.keys, fromCache: true };
  }
  const resp = await fetchFn(GOOGLE_JWKS_URL, {
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    throw new Error(`Google certs HTTP ${resp.status}`);
  }
  const data = await readJsonBounded<{ keys?: AccessJwk[] }>(resp, 'Google certs');
  const keys = Array.isArray(data.keys) ? data.keys : [];
  googleJwksCache = { fetchedAt: Date.now(), keys };
  return { keys, fromCache: false };
}

/**
 * Verify a Google Sign-In ID token (RS256) against Google's JWK set and expected client ID.
 */
export async function verifyGoogleIdToken(params: {
  idToken: string;
  expectedClientId: string;
  jwksOverride?: AccessJwk[];
  fetchFn?: typeof fetch;
}): Promise<{
  ok: boolean;
  email?: string;
  name?: string;
  picture?: string;
  sub?: string;
  error?: string;
}> {
  const token = (params.idToken || '').trim();
  const expectedAud = (params.expectedClientId || '').trim();
  if (!token || token.length > 8192 || !expectedAud) {
    return { ok: false, error: 'Thiếu Google ID token hoặc Client ID' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, error: 'Google ID token không đúng định dạng JWT' };
  }

  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(parts[0]);
  const payload = decodeBase64UrlJson<{
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    iat?: unknown;
    email?: unknown;
    email_verified?: unknown;
    name?: unknown;
    picture?: unknown;
    sub?: unknown;
  }>(parts[1]);

  if (!header || !payload || header.alg !== 'RS256') {
    return { ok: false, error: 'Google ID token không sử dụng thuật toán RS256 hợp lệ' };
  }

  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
    return { ok: false, error: 'Google ID token có issuer không hợp lệ' };
  }

  if (typeof payload.aud !== 'string' || payload.aud !== expectedAud) {
    return { ok: false, error: 'Google ID token không khớp Client ID' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false, error: 'Google ID token đã hết hạn' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    return { ok: false, error: 'Google ID token có thời gian phát hành không hợp lệ' };
  }
  if (payload.email_verified !== true) {
    return { ok: false, error: 'Tài khoản Google chưa xác minh email' };
  }
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { ok: false, error: 'Google ID token không chứa địa chỉ email hợp lệ' };
  }

  let keys: AccessJwk[];
  if (params.jwksOverride) {
    keys = params.jwksOverride;
  } else {
    const fetchFn = params.fetchFn ?? fetch;
    try {
      const first = await fetchGoogleJwks(false, fetchFn);
      keys = first.keys;
      if (
        header.kid &&
        first.fromCache &&
        !keys.some((k) => k.kid === header.kid && k.kty === 'RSA')
      ) {
        const refreshed = await fetchGoogleJwks(true, fetchFn);
        keys = refreshed.keys;
      }
    } catch {
      return { ok: false, error: 'Không thể tải khoá công khai từ Google OAuth' };
    }
  }

  const candidateKeys = header.kid
    ? keys.filter((k) => k.kid === header.kid && k.kty === 'RSA')
    : keys.filter((k) => k.kty === 'RSA');

  if (!(await verifyRs256JwtSignature(parts, candidateKeys))) {
    return { ok: false, error: 'Chữ ký Google ID token không hợp lệ' };
  }

  return {
    ok: true,
    email,
    ...(typeof payload.name === 'string' && payload.name.trim() ? { name: payload.name.trim() } : {}),
    ...(typeof payload.picture === 'string' && payload.picture.trim()
      ? { picture: payload.picture.trim() }
      : {}),
    ...(typeof payload.sub === 'string' && payload.sub.trim() ? { sub: payload.sub.trim() } : {}),
  };
}

export async function verifyCloudflareAccessJwt(
  request: Request,
  env: Env,
): Promise<{ ok: boolean; email?: string }> {
  const teamHost = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN || '');
  const expectedAud = (env.CF_ACCESS_AUD || '').trim();
  if (!teamHost || !expectedAud) return { ok: false };

  const token = request.headers.get('cf-access-jwt-assertion')?.trim();
  if (!token) return { ok: false };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false };

  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(parts[0]);
  const payload = decodeBase64UrlJson<{
    iss?: string;
    aud?: string | string[];
    exp?: number;
    nbf?: number;
    email?: string;
  }>(parts[1]);
  if (!header || !payload || header.alg !== 'RS256') {
    return { ok: false };
  }

  const expectedIss = `https://${teamHost}`;
  const issHost = payload.iss ? normalizeTeamDomain(payload.iss) : '';
  if (issHost !== teamHost && payload.iss !== expectedIss) {
    return { ok: false };
  }

  const audList = Array.isArray(payload.aud)
    ? payload.aud.map(String)
    : typeof payload.aud === 'string'
      ? [payload.aud]
      : [];
  if (!audList.includes(expectedAud)) {
    return { ok: false };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec - 30) {
    return { ok: false };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 30) {
    return { ok: false };
  }

  let keys: AccessJwk[];
  try {
    keys = await fetchAccessJwks(teamHost);
  } catch {
    return { ok: false };
  }

  const candidateKeys = header.kid
    ? keys.filter((k) => k.kid === header.kid && k.kty === 'RSA')
    : keys.filter((k) => k.kty === 'RSA');

  if (await verifyRs256JwtSignature(parts, candidateKeys)) {
    return { ok: true, email: typeof payload.email === 'string' ? payload.email : undefined };
  }

  return { ok: false };
}

export async function verifyTurnstileToken(params: {
  token: string;
  remoteIp: string;
  expectedHostname: string;
  secretKey: string;
}): Promise<{ ok: boolean; error?: string }> {
  const token = (params.token || '').trim();
  if (!token || token.length > 2048) {
    return { ok: false, error: 'Vui lòng hoàn tất xác minh bảo mật Turnstile' };
  }

  try {
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        secret: params.secretKey.trim(),
        response: token,
        remoteip: params.remoteIp,
      }),
    });
    if (!resp.ok) {
      return { ok: false, error: 'Không thể xác minh Turnstile với Cloudflare' };
    }
    const result = await readJsonBounded<{
      success?: boolean;
      action?: string;
      hostname?: string;
    }>(resp, 'Turnstile verify');
    if (!result.success) {
      return { ok: false, error: 'Xác minh Turnstile không hợp lệ hoặc đã hết hạn' };
    }
    if (result.action && result.action !== 'login') {
      return { ok: false, error: 'Turnstile action không khớp' };
    }
    if (
      result.hostname &&
      params.expectedHostname &&
      result.hostname.toLowerCase() !== params.expectedHostname.toLowerCase()
    ) {
      return { ok: false, error: 'Turnstile hostname không khớp' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Lỗi kết nối khi xác minh Cloudflare Turnstile' };
  }
}

export function clearAccessJwksCache(): void {
  jwksCache.clear();
  rsaVerifyKeyCache.clear();
}

export function clearGoogleJwksCache(): void {
  googleJwksCache = null;
  rsaVerifyKeyCache.clear();
}
