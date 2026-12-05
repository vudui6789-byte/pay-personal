import { describe, expect, it, vi } from 'vitest';
import {
  hashPasswordPbkdf2,
  sha256Hex,
  signAdminSession,
  verifyAdminSession,
  verifyAdminSessionDecoded,
  verifyPasswordPbkdf2,
} from '../src/worker/crypto';
import {
  createAdminSessionRecord,
  createManualMcpOauthClient,
  deleteMcpOauthClient,
  ensureSchema,
  getSettings,
  listActiveAdminSessions,
  listMcpOauthClients,
  resolveAllowedAdminEmails,
  resolveGoogleClientId,
  resolveRuntimeSecrets,
  revokeAdminSessionById,
  revokeAdminSessionBySessionId,
  revokeOtherAdminSessions,
  touchAdminSession,
  updateCustomAdminPassword,
  updateSettings,
  validateTrackedAdminSession,
  verifyAdminPasswordInput,
} from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { clearGoogleJwksCache, verifyGoogleIdToken, type AccessJwk } from '../src/worker/security';
import { createMemoryD1 } from './helpers/d1-sqlite';

function toBase64UrlBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toBase64UrlJson(obj: unknown): string {
  return toBase64UrlBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

async function createEphemeralRsaSigner(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: AccessJwk;
  signJwt: (payload: Record<string, unknown>, algOverride?: string) => Promise<string>;
}> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;

  const exportedJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
  const publicJwk: AccessJwk = {
    ...exportedJwk,
    kid,
    use: 'sig',
    alg: 'RS256',
  };

  return {
    privateKey: keyPair.privateKey,
    publicJwk,
    async signJwt(payload: Record<string, unknown>, algOverride = 'RS256') {
      const header = toBase64UrlJson({ alg: algOverride, typ: 'JWT', kid });
      const body = toBase64UrlJson(payload);
      const signingInput = `${header}.${body}`;
      const sigBuf = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        keyPair.privateKey,
        new TextEncoder().encode(signingInput),
      );
      return `${signingInput}.${toBase64UrlBytes(new Uint8Array(sigBuf))}`;
    },
  };
}

function createEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ...overrides,
  };
}

describe('Otter Auth Upgrade — Crypto, Persistence, Sessions & Google ID Token', () => {
  it('hashes and verifies passwords via Web Crypto PBKDF2 with safe iteration bounds', async () => {
    const hash1 = await hashPasswordPbkdf2('MyS3curePass!', 10_000);
    const hash2 = await hashPasswordPbkdf2('MyS3curePass!', 10_000);
    expect(hash1).toMatch(/^pbkdf2\$10000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(hash1).not.toBe(hash2); // unique random 16-byte salt

    expect(await verifyPasswordPbkdf2('MyS3curePass!', hash1)).toBe(true);
    expect(await verifyPasswordPbkdf2('WrongPass!', hash1)).toBe(false);
    expect(await verifyPasswordPbkdf2('', hash1)).toBe(false);

    // Reject malformed format or out-of-range iterations
    const parts = hash1.split('$');
    expect(await verifyPasswordPbkdf2('MyS3curePass!', `pbkdf2$9999$${parts[2]}$${parts[3]}`)).toBe(false);
    expect(await verifyPasswordPbkdf2('MyS3curePass!', `pbkdf2$500001$${parts[2]}$${parts[3]}`)).toBe(false);
    expect(await verifyPasswordPbkdf2('MyS3curePass!', 'plain$10000$abcd$efgh')).toBe(false);
    await expect(hashPasswordPbkdf2('short', 500)).rejects.toThrow(/iterations/i);
  });

  it('signs and decodes admin session metadata while keeping verifyAdminSession compatible', async () => {
    const secret = 'test-session-secret-123';
    const token = await signAdminSession(secret, 3600, {
      jti: 'adm_test_001',
      email: 'owner@example.com',
      method: 'google',
    });

    expect(await verifyAdminSession(token, secret)).toBe(true);
    const decoded = await verifyAdminSessionDecoded(token, secret);
    expect(decoded.valid).toBe(true);
    expect(decoded.jti).toBe('adm_test_001');
    expect(decoded.email).toBe('owner@example.com');
    expect(decoded.method).toBe('google');
    expect(typeof decoded.exp).toBe('number');

    // Legacy token without metadata remains valid
    const legacy = await signAdminSession(secret, 3600);
    const decodedLegacy = await verifyAdminSessionDecoded(legacy, secret);
    expect(decodedLegacy).toMatchObject({ valid: true });
    expect(decodedLegacy.jti).toBeUndefined();

    // Tampered or expired tokens fail
    expect(await verifyAdminSession(`${token}x`, secret)).toBe(false);
    const expired = await signAdminSession(secret, -5, { jti: 'adm_exp' });
    expect((await verifyAdminSessionDecoded(expired, secret)).valid).toBe(false);
  });

  it('supports custom PBKDF2 password lifecycle, generated cleanup, and env lock enforcement', async () => {
    const db = createMemoryD1();
    const envNoPass = createEnv(db);

    // Initially uses generated password
    const initialSecrets = await resolveRuntimeSecrets(db, envNoPass);
    expect(initialSecrets.passwordSource).toBe('generated');
    expect(initialSecrets.adminPasswordGenerated).toBe(true);
    expect(initialSecrets.adminPasswordHash).toBeNull();
    expect(await verifyAdminPasswordInput(initialSecrets.adminPassword, initialSecrets)).toBe(true);

    // Enforces length 8..128
    await expect(updateCustomAdminPassword(db, envNoPass, 'short')).rejects.toThrow(/8.*128/);
    await expect(updateCustomAdminPassword(db, envNoPass, 'a'.repeat(129))).rejects.toThrow(/8.*128/);

    // Updates to custom PBKDF2 password & removes generated password
    await updateCustomAdminPassword(db, envNoPass, 'NewStrongPass#2026');
    const genRow = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind('generated_admin_password')
      .first<{ value: string }>();
    expect(genRow).toBeNull();
    const claimedRow = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind('generated_admin_password_claimed')
      .first<{ value: string }>();
    expect(claimedRow?.value).toBe('true');

    const customSecrets = await resolveRuntimeSecrets(db, envNoPass);
    expect(customSecrets.passwordSource).toBe('custom');
    expect(customSecrets.adminPassword).toBe('__custom_hash__');
    expect(customSecrets.adminPasswordHash).toMatch(/^pbkdf2\$100000\$/);
    expect(customSecrets.adminPasswordGenerated).toBe(false);
    expect(await verifyAdminPasswordInput('NewStrongPass#2026', customSecrets)).toBe(true);
    expect(await verifyAdminPasswordInput('__custom_hash__', customSecrets)).toBe(false);
    expect(await verifyAdminPasswordInput('wrong-password', customSecrets)).toBe(false);

    // When env.ADMIN_PASSWORD is set, passwordSource is 'env' and updateCustomAdminPassword rejects
    const envLocked = createEnv(db, { ADMIN_PASSWORD: 'EnvLockedPassword!' });
    const envSecrets = await resolveRuntimeSecrets(db, envLocked);
    expect(envSecrets.passwordSource).toBe('env');
    expect(await verifyAdminPasswordInput('EnvLockedPassword!', envSecrets)).toBe(true);
    expect(await verifyAdminPasswordInput('NewStrongPass#2026', envSecrets)).toBe(false);
    await expect(updateCustomAdminPassword(db, envLocked, 'AnotherPass#2026')).rejects.toThrow(/ADMIN_PASSWORD/);
  });

  it('tracks, touches, lists, and revokes admin_sessions without storing raw tokens', async () => {
    const db = createMemoryD1();
    await ensureSchema(db);

    const rawTok1 = 'tok_raw_device_1_secret';
    const rawTok2 = 'tok_raw_device_2_secret';
    const rawTok3 = 'tok_raw_device_3_secret';

    const rec1 = await createAdminSessionRecord(db, {
      sessionId: 'adm_s1',
      rawToken: rawTok1,
      authMethod: 'password',
      ipAddress: '203.0.113.10',
      userAgent: 'Mozilla/5.0 Chrome/130',
      ttlSeconds: 3600,
    });
    const rec2 = await createAdminSessionRecord(db, {
      sessionId: 'adm_s2',
      rawToken: rawTok2,
      authMethod: 'google',
      userEmail: 'Admin@Example.com',
      ipAddress: '203.0.113.20',
      userAgent: 'Mozilla/5.0 Safari/18',
      ttlSeconds: 3600,
    });
    await createAdminSessionRecord(db, {
      sessionId: 'adm_s3',
      rawToken: rawTok3,
      authMethod: 'password',
      ttlSeconds: 3600,
    });

    // Verify raw token is NOT stored in DB, only SHA-256 hash
    const dbRow = await db
      .prepare('SELECT session_token_hash FROM admin_sessions WHERE session_id = ?')
      .bind('adm_s1')
      .first<{ session_token_hash: string }>();
    expect(dbRow?.session_token_hash).toBe(await sha256Hex(rawTok1));
    expect(dbRow?.session_token_hash).not.toBe(rawTok1);

    expect(await validateTrackedAdminSession(db, 'adm_s1', rawTok1)).toBe(true);
    expect(await validateTrackedAdminSession(db, 'adm_s1', 'wrong-raw-token')).toBe(false);

    // Touch updates last_used_at
    await new Promise((r) => setTimeout(r, 15));
    await touchAdminSession(db, 'adm_s2');

    const active = await listActiveAdminSessions(db, 'adm_s2');
    expect(active).toHaveLength(3);
    const currentItem = active.find((s) => s.session_id === 'adm_s2');
    expect(currentItem?.is_current).toBe(true);
    expect(currentItem?.user_email).toBe('admin@example.com');
    expect(active.find((s) => s.session_id === 'adm_s1')?.is_current).toBe(false);

    // Revoke by id & by session_id & revokeOthers
    expect(await revokeAdminSessionById(db, rec1.id)).toBe(true);
    expect(await validateTrackedAdminSession(db, 'adm_s1', rawTok1)).toBe(false);

    const revokedOthers = await revokeOtherAdminSessions(db, rec2.session_id);
    expect(revokedOthers).toBe(1); // adm_s3 revoked, adm_s2 kept
    expect(await validateTrackedAdminSession(db, 'adm_s3', rawTok3)).toBe(false);
    expect(await validateTrackedAdminSession(db, 'adm_s2', rawTok2)).toBe(true);

    expect(await revokeAdminSessionBySessionId(db, 'adm_s2')).toBe(true);
    expect(await listActiveAdminSessions(db, 'adm_s2')).toHaveLength(0);
  });

  it('verifies Google ID tokens with ephemeral RS256 keys, claim checks, and JWKS kid-miss refetch', async () => {
    clearGoogleJwksCache();
    const signer1 = await createEphemeralRsaSigner('kid-1');
    const signer2 = await createEphemeralRsaSigner('kid-2');
    const clientId = '1234567890-abc.apps.googleusercontent.com';
    const nowSec = Math.floor(Date.now() / 1000);

    const validToken = await signer1.signJwt({
      iss: 'https://accounts.google.com',
      aud: clientId,
      exp: nowSec + 600,
      iat: nowSec - 10,
      email: '  Owner@Example.COM ',
      email_verified: true,
      name: 'Pham Thanh Nam',
      picture: 'https://lh3.googleusercontent.com/a/photo',
      sub: 'google-sub-123',
    });

    const okRes = await verifyGoogleIdToken({
      idToken: validToken,
      expectedClientId: clientId,
      jwksOverride: [signer1.publicJwk],
    });
    expect(okRes).toEqual({
      ok: true,
      email: 'owner@example.com',
      name: 'Pham Thanh Nam',
      picture: 'https://lh3.googleusercontent.com/a/photo',
      sub: 'google-sub-123',
    });

    // Reject wrong aud, iss, unverified email, expired, future iat, wrong alg, tampered sig
    const badAud = await signer1.signJwt({
      iss: 'accounts.google.com',
      aud: 'other-client',
      exp: nowSec + 600,
      iat: nowSec,
      email: 'owner@example.com',
      email_verified: true,
    });
    expect((await verifyGoogleIdToken({ idToken: badAud, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    const badIss = await signer1.signJwt({
      iss: 'https://evil.example.com',
      aud: clientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'owner@example.com',
      email_verified: true,
    });
    expect((await verifyGoogleIdToken({ idToken: badIss, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    const unverifiedEmail = await signer1.signJwt({
      iss: 'https://accounts.google.com',
      aud: clientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'owner@example.com',
      email_verified: false,
    });
    expect((await verifyGoogleIdToken({ idToken: unverifiedEmail, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    const expiredToken = await signer1.signJwt({
      iss: 'https://accounts.google.com',
      aud: clientId,
      exp: nowSec - 10,
      iat: nowSec - 300,
      email: 'owner@example.com',
      email_verified: true,
    });
    expect((await verifyGoogleIdToken({ idToken: expiredToken, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    const futureIat = await signer1.signJwt({
      iss: 'https://accounts.google.com',
      aud: clientId,
      exp: nowSec + 1000,
      iat: nowSec + 600,
      email: 'owner@example.com',
      email_verified: true,
    });
    expect((await verifyGoogleIdToken({ idToken: futureIat, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    const badAlg = await signer1.signJwt(
      {
        iss: 'https://accounts.google.com',
        aud: clientId,
        exp: nowSec + 600,
        iat: nowSec,
        email: 'owner@example.com',
        email_verified: true,
      },
      'HS256',
    );
    expect((await verifyGoogleIdToken({ idToken: badAlg, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    // Tampered signature
    const parts = validToken.split('.');
    const tampered = `${parts[0]}.${parts[1]}.AAAA${parts[2].slice(4)}`;
    expect((await verifyGoogleIdToken({ idToken: tampered, expectedClientId: clientId, jwksOverride: [signer1.publicJwk] })).ok).toBe(false);

    // Cache hit & automatic single refetch when kid is rotated
    let fetchCount = 0;
    const mockFetch = vi.fn(async () => {
      fetchCount += 1;
      const keys = fetchCount === 1 ? [signer1.publicJwk] : [signer1.publicJwk, signer2.publicJwk];
      return new Response(JSON.stringify({ keys }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const firstVerify = await verifyGoogleIdToken({
      idToken: validToken,
      expectedClientId: clientId,
      fetchFn: mockFetch,
    });
    expect(firstVerify.ok).toBe(true);
    expect(fetchCount).toBe(1);

    // Same kid uses cache (no extra fetch)
    const cachedVerify = await verifyGoogleIdToken({
      idToken: validToken,
      expectedClientId: clientId,
      fetchFn: mockFetch,
    });
    expect(cachedVerify.ok).toBe(true);
    expect(fetchCount).toBe(1);

    // Rotated kid triggers 1 refetch and succeeds
    const rotatedToken = await signer2.signJwt({
      iss: 'accounts.google.com',
      aud: clientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'rotated@example.com',
      email_verified: true,
    });
    const rotatedVerify = await verifyGoogleIdToken({
      idToken: rotatedToken,
      expectedClientId: clientId,
      fetchFn: mockFetch,
    });
    expect(rotatedVerify.ok).toBe(true);
    expect(rotatedVerify.email).toBe('rotated@example.com');
    expect(fetchCount).toBe(2);
  });

  it('persists Google auth settings, mcp_disabled_groups, and resolves allowed emails & client ID', async () => {
    const db = createMemoryD1();
    const env = createEnv(db, {
      GOOGLE_CLIENT_ID: 'env-google-client.apps.googleusercontent.com',
      ADMIN_ALLOWED_EMAILS: 'EnvAdmin@Example.com, ops@example.com ',
    });

    const initial = await getSettings(db, env);
    expect(initial.google_auth_enabled).toBe(false);
    expect(initial.google_client_id).toBe('');
    expect(initial.admin_allowed_emails).toEqual([]);
    expect(initial.mcp_disabled_groups).toEqual([]);
    expect(resolveGoogleClientId(initial, env)).toBe('env-google-client.apps.googleusercontent.com');
    expect(resolveAllowedAdminEmails(initial, env)).toEqual(['envadmin@example.com', 'ops@example.com']);

    await expect(updateSettings(db, { admin_allowed_emails: ['not-an-email'] }, env)).rejects.toThrow(/email/i);
    await expect(
      updateSettings(db, { mcp_disabled_groups: ['invalid_group' as never] }, env),
    ).rejects.toThrow(/nhóm công cụ/i);

    const updated = await updateSettings(
      db,
      {
        google_auth_enabled: true,
        google_client_id: '  db-client-id.apps.googleusercontent.com  ',
        admin_allowed_emails: ['Owner@Example.com', 'ops@example.com', 'owner@example.com'],
        mcp_disabled_groups: ['studio', 'ops', 'studio'],
      },
      env,
    );

    expect(updated.google_auth_enabled).toBe(true);
    expect(updated.google_client_id).toBe('db-client-id.apps.googleusercontent.com');
    expect(updated.admin_allowed_emails).toEqual(['owner@example.com', 'ops@example.com']);
    expect(updated.mcp_disabled_groups).toEqual(['studio', 'ops']);
    expect(resolveGoogleClientId(updated, env)).toBe('db-client-id.apps.googleusercontent.com');
    expect(resolveAllowedAdminEmails(updated, env)).toEqual([
      'owner@example.com',
      'ops@example.com',
      'envadmin@example.com',
    ]);
  });

  it('supports manual mcp_oauth_clients CRUD and revokes active tokens on delete', async () => {
    const db = createMemoryD1();
    await ensureSchema(db);

    const publicClient = await createManualMcpOauthClient(db, {
      client_name: 'Local PKCE CLI',
      redirect_uris: ['http://127.0.0.1:4100/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(publicClient.clientSecret).toBeUndefined();
    expect(publicClient.client.token_endpoint_auth_method).toBe('none');

    const gptClient = await createManualMcpOauthClient(db, {
      client_name: 'ChatGPT Custom GPT',
      redirect_uris: ['https://chatgpt.com/aip/*', 'https://chat.openai.com/aip/*'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(gptClient.clientSecret).toMatch(/^mcp_sec_/);
    expect(gptClient.client.token_endpoint_auth_method).toBe('client_secret_basic');
    expect(gptClient.client.redirect_uris).toEqual([
      'https://chatgpt.com/aip/*',
      'https://chat.openai.com/aip/*',
    ]);

    // Verify secret is stored hashed, not plaintext
    const row = await db
      .prepare('SELECT client_secret_hash FROM mcp_oauth_clients WHERE client_id = ?')
      .bind(gptClient.client.client_id)
      .first<{ client_secret_hash: string }>();
    expect(row?.client_secret_hash).toBe(await sha256Hex(gptClient.clientSecret!));

    // Insert an active token & an auth code for gptClient
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO mcp_oauth_tokens (
          access_token_hash, refresh_token_hash, client_id, client_name, scope, resource,
          expires_at, refresh_expires_at, last_used_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, 'mcp:read', NULL, ?, ?, ?, NULL, ?)`,
      )
      .bind('hash_acc_1', 'hash_ref_1', gptClient.client.client_id, 'ChatGPT Custom GPT', futureIso, futureIso, nowIso, nowIso)
      .run();

    const clients = await listMcpOauthClients(db);
    const listedGpt = clients.find((c) => c.client_id === gptClient.client.client_id);
    expect(listedGpt?.active_tokens).toBe(1);
    expect(listedGpt?.last_used_at).toBe(nowIso);

    const deleted = await deleteMcpOauthClient(db, gptClient.client.client_id);
    expect(deleted).toBe(true);
    expect(await deleteMcpOauthClient(db, gptClient.client.client_id)).toBe(false);

    const tokenAfter = await db
      .prepare('SELECT revoked_at FROM mcp_oauth_tokens WHERE access_token_hash = ?')
      .bind('hash_acc_1')
      .first<{ revoked_at: string | null }>();
    expect(tokenAfter?.revoked_at).not.toBeNull();
    expect((await listMcpOauthClients(db)).map((c) => c.client_id)).toEqual([publicClient.client.client_id]);
  });

  it('wires HTTP routes for tracked sessions, password change + OAuth consent, Google login, and OAuth clients CRUD', async () => {
    clearGoogleJwksCache();
    const db = createMemoryD1();
    const env = createEnv(db);

    const extractCookie = (res: Response): string => {
      const setCookie = res.headers.get('set-cookie') || '';
      expect(setCookie).toContain('SameSite=Lax');
      const m = setCookie.match(/pp_session=([^;]+)/);
      if (!m) throw new Error(`Missing pp_session cookie in: ${setCookie}`);
      return `pp_session=${m[1]}`;
    };

    // 1. Initial /api/auth/me exposes generated password & strict CSP with Google origins
    const initialMeRes = await worker.fetch(new Request('https://pay.example.com/api/auth/me'), env);
    expect(initialMeRes.status).toBe(200);
    const csp = initialMeRes.headers.get('content-security-policy') || '';
    expect(csp).toContain('https://accounts.google.com');
    expect(csp).toContain('https://lh3.googleusercontent.com');
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const initialMe = (await initialMeRes.json()) as {
      authenticated: boolean;
      password_source: string;
      generated_admin_password: string | null;
      google_auth_enabled: boolean;
      google_client_id: string | null;
    };
    expect(initialMe.authenticated).toBe(false);
    expect(initialMe.password_source).toBe('generated');
    expect(initialMe.generated_admin_password).toBeTruthy();
    expect(initialMe.google_auth_enabled).toBe(false);
    expect(initialMe.google_client_id).toBeNull();

    // 2. Login twice -> 2 tracked sessions, revoke-others invalidates older cookie
    const login1 = await worker.fetch(
      new Request('https://pay.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: initialMe.generated_admin_password }),
      }),
      env,
    );
    expect(login1.status).toBe(200);
    const cookie1 = extractCookie(login1);

    const login2 = await worker.fetch(
      new Request('https://pay.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'TestBrowser/2.0' },
        body: JSON.stringify({ password: initialMe.generated_admin_password }),
      }),
      env,
    );
    expect(login2.status).toBe(200);
    const cookie2 = extractCookie(login2);

    const sessionsRes = await worker.fetch(
      new Request('https://pay.example.com/api/auth/sessions', { headers: { Cookie: cookie2 } }),
      env,
    );
    expect(sessionsRes.status).toBe(200);
    const sessionsJson = (await sessionsRes.json()) as {
      data: Array<{ id: number; is_current: boolean; auth_method: string }>;
    };
    expect(sessionsJson.data).toHaveLength(2);
    expect(sessionsJson.data.filter((s) => s.is_current)).toHaveLength(1);

    const revokeOthersRes = await worker.fetch(
      new Request('https://pay.example.com/api/auth/sessions/revoke-others', {
        method: 'POST',
        headers: { Cookie: cookie2 },
      }),
      env,
    );
    expect(revokeOthersRes.status).toBe(200);
    expect(((await revokeOthersRes.json()) as { revoked: number }).revoked).toBe(1);

    const oldCookieMe = await worker.fetch(
      new Request('https://pay.example.com/api/auth/sessions', { headers: { Cookie: cookie1 } }),
      env,
    );
    expect(oldCookieMe.status).toBe(401);

    // 3. Change admin password -> rotates sessionSecret, keeps current session logged in, updates /oauth/authorize check
    const wrongPassRes = await worker.fetch(
      new Request('https://pay.example.com/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie2 },
        body: JSON.stringify({ current_password: 'wrong-password', new_password: 'NewStrongPassword!99' }),
      }),
      env,
    );
    expect(wrongPassRes.status).toBe(401);

    const changePassRes = await worker.fetch(
      new Request('https://pay.example.com/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie2 },
        body: JSON.stringify({
          current_password: initialMe.generated_admin_password,
          new_password: 'NewStrongPassword!99',
        }),
      }),
      env,
    );
    expect(changePassRes.status).toBe(200);
    const cookieAfterPass = extractCookie(changePassRes);

    const meAfterPass = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/auth/me', { headers: { Cookie: cookieAfterPass } }),
        env,
      )
    ).json()) as { authenticated: boolean; password_source: string; auth_method: string };
    expect(meAfterPass.authenticated).toBe(true);
    expect(meAfterPass.password_source).toBe('custom');
    expect(meAfterPass.auth_method).toBe('password');

    // Old generated password no longer works, new custom password works
    const oldLoginFail = await worker.fetch(
      new Request('https://pay.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: initialMe.generated_admin_password }),
      }),
      env,
    );
    expect(oldLoginFail.status).toBe(401);

    // Verify /oauth/authorize POST validates against custom PBKDF2 password hash
    const createdClientRes = await worker.fetch(
      new Request('https://pay.example.com/api/mcp/oauth/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieAfterPass },
        body: JSON.stringify({
          client_name: 'Otter Manual Client',
          redirect_uris: ['https://chatgpt.com/aip/*'],
          token_endpoint_auth_method: 'client_secret_basic',
        }),
      }),
      env,
    );
    expect(createdClientRes.status).toBe(201);
    const createdClientJson = (await createdClientRes.json()) as {
      data: { client_id: string; redirect_uris: string[] };
      client_secret?: string;
    };
    expect(createdClientJson.client_secret).toMatch(/^mcp_sec_/);

    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const verifier = toBase64UrlBytes(verifierBytes);
    const challenge = toBase64UrlBytes(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));

    const badOauthAuth = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: createdClientJson.data.client_id,
          redirect_uri: 'https://chatgpt.com/aip/g-123/oauth/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          decision: 'allow',
          password: '__custom_hash__',
        }).toString(),
      }),
      env,
    );
    expect(badOauthAuth.status).toBe(401);

    const okOauthAuth = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: createdClientJson.data.client_id,
          redirect_uri: 'https://chatgpt.com/aip/g-123/oauth/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          decision: 'allow',
          password: 'NewStrongPassword!99',
        }).toString(),
      }),
      env,
    );
    expect(okOauthAuth.status).toBe(302);
    expect(okOauthAuth.headers.get('location')).toContain('code=mcp_code_');

    // List and delete manual OAuth client
    const listClientsRes = await worker.fetch(
      new Request('https://pay.example.com/api/mcp/oauth/clients', { headers: { Cookie: cookieAfterPass } }),
      env,
    );
    expect(listClientsRes.status).toBe(200);
    expect(((await listClientsRes.json()) as { data: unknown[] }).data).toHaveLength(1);

    const delClientRes = await worker.fetch(
      new Request(`https://pay.example.com/api/mcp/oauth/clients/${encodeURIComponent(createdClientJson.data.client_id)}`, {
        method: 'DELETE',
        headers: { Cookie: cookieAfterPass },
      }),
      env,
    );
    expect(delClientRes.status).toBe(200);
    const delAgainRes = await worker.fetch(
      new Request(`https://pay.example.com/api/mcp/oauth/clients/${encodeURIComponent(createdClientJson.data.client_id)}`, {
        method: 'DELETE',
        headers: { Cookie: cookieAfterPass },
      }),
      env,
    );
    expect(delAgainRes.status).toBe(404);

    // 4. Google Sign-In HTTP flow
    const googleClientId = 'otter-http-client.apps.googleusercontent.com';
    const googleSigner = await createEphemeralRsaSigner('google-http-kid');
    const nowSec = Math.floor(Date.now() / 1000);
    const disallowedToken = await googleSigner.signJwt({
      iss: 'https://accounts.google.com',
      aud: googleClientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'stranger@example.com',
      email_verified: true,
    });
    const allowedToken = await googleSigner.signJwt({
      iss: 'https://accounts.google.com',
      aud: googleClientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'Owner@Example.com',
      email_verified: true,
    });

    // Disabled initially -> 403
    const disabledGoogleRes = await worker.fetch(
      new Request('https://pay.example.com/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: allowedToken }),
      }),
      env,
    );
    expect(disabledGoogleRes.status).toBe(403);

    await updateSettings(
      db,
      {
        google_auth_enabled: true,
        google_client_id: googleClientId,
        admin_allowed_emails: ['owner@example.com'],
      },
      env,
    );

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (targetUrl.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
        return new Response(JSON.stringify({ keys: [googleSigner.publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    });

    try {
      const rejectedGoogleRes = await worker.fetch(
        new Request('https://pay.example.com/api/auth/google', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: disallowedToken }),
        }),
        env,
      );
      expect(rejectedGoogleRes.status).toBe(403);

      const okGoogleRes = await worker.fetch(
        new Request('https://pay.example.com/api/auth/google', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: allowedToken }),
        }),
        env,
      );
      expect(okGoogleRes.status).toBe(200);
      expect(((await okGoogleRes.json()) as { ok: boolean; email: string }).email).toBe('owner@example.com');
      const googleCookie = extractCookie(okGoogleRes);

      const googleMeRes = await worker.fetch(
        new Request('https://pay.example.com/api/auth/me', { headers: { Cookie: googleCookie } }),
        env,
      );
      const googleMe = (await googleMeRes.json()) as {
        authenticated: boolean;
        auth_method: string;
        user_email: string;
        google_auth_enabled: boolean;
        google_client_id: string;
      };
      expect(googleMe.authenticated).toBe(true);
      expect(googleMe.auth_method).toBe('google');
      expect(googleMe.user_email).toBe('owner@example.com');
      expect(googleMe.google_auth_enabled).toBe(true);
      expect(googleMe.google_client_id).toBe(googleClientId);

      // Logout revokes the tracked Google session so replaying cookie fails
      const logoutRes = await worker.fetch(
        new Request('https://pay.example.com/api/auth/logout', {
          method: 'POST',
          headers: { Cookie: googleCookie },
        }),
        env,
      );
      expect(logoutRes.status).toBe(200);
      const replayAfterLogout = await worker.fetch(
        new Request('https://pay.example.com/api/auth/sessions', { headers: { Cookie: googleCookie } }),
        env,
      );
      expect(replayAfterLogout.status).toBe(401);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
