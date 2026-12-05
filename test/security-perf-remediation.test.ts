import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { verifyAdminSessionDecoded } from '../src/worker/crypto';
import { ensureSchema, invalidateSettingsCache, resolveRuntimeSecrets, updateSettings } from '../src/worker/db';
import { RealtimeHub } from '../src/worker/realtime';
import { clearGoogleJwksCache, type AccessJwk } from '../src/worker/security';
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
  publicJwk: AccessJwk;
  signJwt: (payload: Record<string, unknown>) => Promise<string>;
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
  const publicJwk: AccessJwk = { ...exportedJwk, kid, use: 'sig', alg: 'RS256' };
  return {
    publicJwk,
    async signJwt(payload: Record<string, unknown>) {
      const header = toBase64UrlJson({ alg: 'RS256', typ: 'JWT', kid });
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

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

async function loginCookie(env: Env, ip = '198.51.100.10'): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost',
        'CF-Connecting-IP': ip,
      },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
}

describe('Security Audit Remediations & Performance Optimizations (F-001 .. F-005)', () => {
  let env: Env;

  beforeEach(() => {
    clearGoogleJwksCache();
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'StrongAdminPass!2026',
      INGEST_SECRET: 'pp_live_rem_ingest_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Remediation',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: rejects cross-origin POST /api/auth/login and POST /api/auth/google with 403', async () => {
    const loginEvil = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
      }),
      env,
    );
    expect(loginEvil.status).toBe(403);

    const loginCrossSite = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
      }),
      env,
    );
    expect(loginCrossSite.status).toBe(403);

    const googleEvil = await worker.fetch(
      new Request('http://localhost/api/auth/google', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ credential: 'fake.jwt.token' }),
      }),
      env,
    );
    expect(googleEvil.status).toBe(403);

    // Same-origin login succeeds
    const cookie = await loginCookie(env);
    expect(cookie).toContain('pp_session=');
  });

  it('F-002: rate-limits repeated wrong current_password attempts on POST /api/auth/password with 429 Retry-After', async () => {
    const cookie = await loginCookie(env, '198.51.100.20');

    for (let i = 0; i < 8; i++) {
      const res = await worker.fetch(
        new Request('http://localhost/api/auth/password', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://localhost',
            Cookie: cookie,
            'CF-Connecting-IP': '198.51.100.21',
          },
          body: JSON.stringify({
            current_password: `WrongPass_${i}`,
            new_password: 'NewValidPassword!2026',
          }),
        }),
        env,
      );
      expect(res.status).toBe(401);
    }

    const throttled = await worker.fetch(
      new Request('http://localhost/api/auth/password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost',
          Cookie: cookie,
          'CF-Connecting-IP': '198.51.100.21',
        },
        body: JSON.stringify({
          current_password: env.ADMIN_PASSWORD,
          new_password: 'NewValidPassword!2026',
        }),
      }),
      env,
    );
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('F-003: revokes Google admin sessions & disconnects targeted Admin WebSockets with 1008 on settings change, logout, and session revocation', async () => {
    const googleClientId = 'f003-client.apps.googleusercontent.com';
    const signer = await createEphemeralRsaSigner('f003-kid');
    const nowSec = Math.floor(Date.now() / 1000);
    const ownerJwt = await signer.signJwt({
      iss: 'https://accounts.google.com',
      aud: googleClientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'owner@example.com',
      email_verified: true,
    });
    const managerJwt = await signer.signJwt({
      iss: 'https://accounts.google.com',
      aud: googleClientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'manager@example.com',
      email_verified: true,
    });

    await updateSettings(
      env.DB,
      {
        google_auth_enabled: true,
        google_client_id: googleClientId,
        admin_allowed_emails: ['owner@example.com', 'manager@example.com'],
      },
      env,
    );

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (targetUrl.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
        return new Response(JSON.stringify({ keys: [signer.publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    });

    // Set up RealtimeHub DO with mocked tracked WebSockets
    const attachments = new Map<WebSocket, unknown>();
    const closedSockets: Array<{ sid: string; code: number; reason: string }> = [];
    const makeWs = (sid: string) => {
      const ws = {
        send: vi.fn(),
        close: (code: number, reason: string) => closedSockets.push({ sid, code, reason }),
        serializeAttachment: (val: unknown) => attachments.set(ws, val),
        deserializeAttachment: () => attachments.get(ws) ?? null,
      } as unknown as WebSocket;
      return ws;
    };

    const socketList: WebSocket[] = [];
    const capturedHubUrls: string[] = [];
    const mockState = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => {
        void fn();
      },
      storage: { sql: { exec: () => ({ toArray: () => [] }) } },
      getWebSockets: () => socketList,
    } as unknown as DurableObjectState;
    const hub = new RealtimeHub(mockState, env);
    const origHubFetch = hub.fetch.bind(hub);
    const hubStub = {
      disconnectAdminSockets: hub.disconnectAdminSockets.bind(hub),
      disconnectStaffSockets: hub.disconnectStaffSockets.bind(hub),
      broadcastTransaction: hub.broadcastTransaction.bind(hub),
      fetch: async (req: Request) => {
        capturedHubUrls.push(req.url);
        if (req.headers.get('Upgrade') !== 'websocket') {
          return new Response('ok', { status: 200 });
        }
        return origHubFetch(req);
      },
    };
    const rtEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () => hubStub,
      } as unknown as DurableObjectNamespace<RealtimeHub>,
    };

    // Log in 1 password admin, 1 owner Google admin, and 1 manager Google admin
    const passCookie = await loginCookie(rtEnv, '198.51.100.30');
    const ownerRes = await worker.fetch(
      new Request('http://localhost/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: JSON.stringify({ credential: ownerJwt }),
      }),
      rtEnv,
    );
    expect(ownerRes.status).toBe(200);
    const ownerCookie = extractSessionCookie(ownerRes);

    const managerRes = await worker.fetch(
      new Request('http://localhost/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: JSON.stringify({ credential: managerJwt }),
      }),
      rtEnv,
    );
    expect(managerRes.status).toBe(200);
    const managerCookie = extractSessionCookie(managerRes);

    const secrets = await resolveRuntimeSecrets(rtEnv.DB, rtEnv);
    const decodeSid = async (cookie: string) => {
      const token = cookie.replace('pp_session=', '');
      const dec = await verifyAdminSessionDecoded(token, secrets.sessionSecret);
      expect(dec.valid).toBe(true);
      return dec.jti!;
    };
    const passSid = await decodeSid(passCookie);
    const ownerSid = await decodeSid(ownerCookie);
    const managerSid = await decodeSid(managerCookie);

    // Verify /api/realtime/ws injects authentic sid and strips client-spoofed sid
    const wsCheckRes = await worker.fetch(
      new Request('http://localhost/api/realtime/ws?sid=spoofed_sid', {
        headers: { Cookie: ownerCookie },
      }),
      rtEnv,
    );
    expect(wsCheckRes.status).toBe(200);
    expect(capturedHubUrls[0]).toContain(`sid=${encodeURIComponent(ownerSid)}`);
    expect(capturedHubUrls[0]).not.toContain('spoofed_sid');

    const passWs = makeWs(passSid);
    passWs.serializeAttachment?.({ role: 'admin', banks: [], sid: passSid });
    const ownerWs = makeWs(ownerSid);
    ownerWs.serializeAttachment?.({ role: 'admin', banks: [], sid: ownerSid });
    const managerWs = makeWs(managerSid);
    managerWs.serializeAttachment?.({ role: 'admin', banks: [], sid: managerSid });
    socketList.push(passWs, ownerWs, managerWs);

    // 1. Remove manager@example.com from admin_allowed_emails -> revokes manager session & closes managerWs (1008) only
    const removeEmailRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: passCookie },
        body: JSON.stringify({ admin_allowed_emails: ['owner@example.com'] }),
      }),
      rtEnv,
    );
    expect(removeEmailRes.status).toBe(200);
    expect(closedSockets).toEqual([
      { sid: managerSid, code: 1008, reason: 'Admin session revoked' },
    ]);
    expect((await worker.fetch(new Request('http://localhost/api/auth/sessions', { headers: { Cookie: managerCookie } }), rtEnv)).status).toBe(401);
    expect((await worker.fetch(new Request('http://localhost/api/auth/sessions', { headers: { Cookie: ownerCookie } }), rtEnv)).status).toBe(200);

    // 2. Disable google_auth_enabled -> revokes remaining Google owner session & closes ownerWs (1008)
    closedSockets.length = 0;
    const disableGoogleRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: passCookie },
        body: JSON.stringify({ google_auth_enabled: false }),
      }),
      rtEnv,
    );
    expect(disableGoogleRes.status).toBe(200);
    expect(closedSockets).toEqual([
      { sid: ownerSid, code: 1008, reason: 'Admin session revoked' },
    ]);
    expect((await worker.fetch(new Request('http://localhost/api/auth/sessions', { headers: { Cookie: ownerCookie } }), rtEnv)).status).toBe(401);
    expect((await worker.fetch(new Request('http://localhost/api/auth/sessions', { headers: { Cookie: passCookie } }), rtEnv)).status).toBe(200);

    // 3. Logout revokes targeted admin WS sid
    closedSockets.length = 0;
    const logoutRes = await worker.fetch(
      new Request('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: passCookie, Origin: 'http://localhost' },
      }),
      rtEnv,
    );
    expect(logoutRes.status).toBe(200);
    expect(closedSockets).toEqual([
      { sid: passSid, code: 1008, reason: 'Admin session revoked' },
    ]);

    // 4. DELETE /api/auth/sessions/:id revokes targeted admin WS sid
    closedSockets.length = 0;
    const passCookieA = await loginCookie(rtEnv, '198.51.100.31');
    const passCookieB = await loginCookie(rtEnv, '198.51.100.32');
    const sidA = await decodeSid(passCookieA);
    const sidB = await decodeSid(passCookieB);
    const wsA = makeWs(sidA);
    wsA.serializeAttachment?.({ role: 'admin', banks: [], sid: sidA });
    const wsB = makeWs(sidB);
    wsB.serializeAttachment?.({ role: 'admin', banks: [], sid: sidB });
    socketList.push(wsA, wsB);

    const sessionsList = (await (
      await worker.fetch(new Request('http://localhost/api/auth/sessions', { headers: { Cookie: passCookieA } }), rtEnv)
    ).json()) as { data: Array<{ id: number; is_current: boolean }> };
    const sessionBRow = sessionsList.data.find((s) => !s.is_current);
    expect(sessionBRow).toBeDefined();

    const delRes = await worker.fetch(
      new Request(`http://localhost/api/auth/sessions/${sessionBRow!.id}`, {
        method: 'DELETE',
        headers: { Cookie: passCookieA, Origin: 'http://localhost' },
      }),
      rtEnv,
    );
    expect(delRes.status).toBe(200);
    expect(closedSockets).toEqual([
      { sid: sidB, code: 1008, reason: 'Admin session revoked' },
    ]);
  });

  it('F-004: OAuth refresh token replay immediately revokes the entire grant (both old and rotated tokens return 400 invalid_grant)', async () => {
    // 1. Register public PKCE client via DCR
    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Replay Audit Client',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          token_endpoint_auth_method: 'none',
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 2. Authorize with PKCE S256
    const verifier = 'f004_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = toBase64UrlBytes(new Uint8Array(digest));

    const authRes = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          decision: 'allow',
          password: env.ADMIN_PASSWORD!,
        }).toString(),
      }),
      env,
    );
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    // 3. Exchange code for initial token pair
    const tokRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(tokRes.status).toBe(200);
    const initialTokens = (await tokRes.json()) as { refresh_token: string };

    // 4. Legitimate refresh rotation -> issues rotated refresh_token
    const rotateRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: initialTokens.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(rotateRes.status).toBe(200);
    const rotatedTokens = (await rotateRes.json()) as { refresh_token: string };
    expect(rotatedTokens.refresh_token).not.toBe(initialTokens.refresh_token);

    // 5. Attacker replays old refresh_token -> 400 invalid_grant AND entire grant revoked
    const replayRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: initialTokens.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(replayRes.status).toBe(400);
    expect(((await replayRes.json()) as { error: string }).error).toBe('invalid_grant');

    // 6. Legitimate rotated refresh_token is now ALSO invalidated (400 invalid_grant)
    const afterReplayRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: rotatedTokens.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(afterReplayRes.status).toBe(400);
    expect(((await afterReplayRes.json()) as { error: string }).error).toBe('invalid_grant');

    // 7. Active OAuth sessions list is empty
    const adminCookie = await loginCookie(env);
    const sessionsRes = await worker.fetch(
      new Request('http://localhost/api/mcp/oauth/sessions', { headers: { Cookie: adminCookie } }),
      env,
    );
    expect(sessionsRes.status).toBe(200);
    expect(((await sessionsRes.json()) as { data: unknown[] }).data).toHaveLength(0);
  });

  it('F-005 & Perf: /img returns ETag + 304 Not Modified, clamps oversized des/badge, and bulk-delete batches >90 rows + scheduled prunes expired auth artifacts', async () => {
    const cookie = await loginCookie(env);

    // Register a bank account
    const accRes = await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          is_default: true,
        }),
      }),
      env,
    );
    expect(accRes.status).toBe(201);

    // Oversized des (>80 chars) and badge (>12 chars) are clamped and return same ETag as clamped values
    const longDes = 'D'.repeat(240);
    const longBadge = 'B'.repeat(50);
    const res1 = await worker.fetch(
      new Request(`http://localhost/img?amount=50000&des=${longDes}&badge=${longBadge}`),
      env,
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get('Content-Type')).toBe('image/png');
    const etag = res1.headers.get('ETag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const pngBytes = new Uint8Array(await res1.arrayBuffer());
    expect(pngBytes.length).toBeGreaterThan(100);

    // Exact clamped query produces identical ETag
    const resClamped = await worker.fetch(
      new Request(`http://localhost/img?amount=50000&des=${'D'.repeat(80)}&badge=${'B'.repeat(12)}`),
      env,
    );
    expect(resClamped.status).toBe(200);
    expect(resClamped.headers.get('ETag')).toBe(etag);

    // If-None-Match returns 304 Not Modified with no body
    const res304 = await worker.fetch(
      new Request(`http://localhost/img?amount=50000&des=${longDes}&badge=${longBadge}`, {
        headers: { 'If-None-Match': etag! },
      }),
      env,
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get('ETag')).toBe(etag);
    expect(res304.body).toBeNull();

    // SVG route /api/qr/img also emits ETag & returns 304
    const svgRes = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=TPB&acc=69238686888&amount=50000&des=DH100'),
      env,
    );
    expect(svgRes.status).toBe(200);
    const svgEtag = svgRes.headers.get('ETag');
    expect(svgEtag).toMatch(/^"[0-9a-f]{32}"$/);
    const svg304 = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=TPB&acc=69238686888&amount=50000&des=DH100', {
        headers: { 'If-None-Match': svgEtag! },
      }),
      env,
    );
    expect(svg304.status).toBe(304);
    expect(svg304.body).toBeNull();

    // Batched bulk-delete across >90 transactions (120 transactions)
    const txStmts: D1PreparedStatement[] = [];
    const nowIso = new Date().toISOString();
    for (let i = 1; i <= 120; i++) {
      txStmts.push(
        env.DB.prepare(
          `INSERT INTO transactions (
            order_id, reference_code, amount, bank_code, bank_name, account_number,
            sender_name, transaction_type, transaction_date, description, source, webhook_status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(`BD${i}`, `REFBD${i}`, 10000 + i, 'TPB', 'TPBank', '69238686888', 'KHACH', 'credit', nowIso, `BD${i}`, 'webhook', 'none', nowIso),
      );
    }
    await env.DB.batch(txStmts);

    const insertedRows = await env.DB.prepare('SELECT id FROM transactions ORDER BY id ASC').all<{ id: number }>();
    const ids = insertedRows.results.map((r) => r.id);
    expect(ids).toHaveLength(120);

    const bulkRes = await worker.fetch(
      new Request('http://localhost/api/transactions/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ids }),
      }),
      env,
    );
    expect(bulkRes.status).toBe(200);
    expect(((await bulkRes.json()) as { ok: boolean; deleted: number }).deleted).toBe(120);

    const remaining = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM transactions').first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);

    // scheduled() prunes expired OAuth codes, stale rate limits, and >7d expired admin sessions
    const oldIso = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO mcp_oauth_codes (code_hash, client_id, client_name, redirect_uri, scope, code_challenge, resource, expires_at, created_at)
         VALUES ('expired_code_hash', 'cli_1', 'Test Client', 'https://example.com/cb', 'mcp:read', 'ch', NULL, ?, ?)`,
      ).bind(oldIso, oldIso),
      env.DB.prepare(
        `INSERT INTO auth_rate_limits (ip, fail_count, window_start) VALUES ('192.0.2.99', 3, 1000)`,
      ),
      env.DB.prepare(
        `INSERT INTO admin_sessions (session_id, session_token_hash, auth_method, created_at, last_used_at, expires_at, revoked_at)
         VALUES ('adm_stale_1', 'hash_stale_1', 'password', ?, ?, ?, ?)`,
      ).bind(oldIso, oldIso, oldIso, oldIso),
    ]);

    const cronTasks: Promise<unknown>[] = [];
    await worker.scheduled!(
      {} as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => cronTasks.push(p), passThroughOnException() {} } as unknown as ExecutionContext,
    );
    await Promise.all(cronTasks);

    const expiredCodeCnt = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM mcp_oauth_codes WHERE code_hash = 'expired_code_hash'").first<{ cnt: number }>();
    const staleRateCnt = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM auth_rate_limits WHERE ip = '192.0.2.99'").first<{ cnt: number }>();
    const staleSessionCnt = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM admin_sessions WHERE session_id = 'adm_stale_1'").first<{ cnt: number }>();
    expect(expiredCodeCnt?.cnt).toBe(0);
    expect(staleRateCnt?.cnt).toBe(0);
    expect(staleSessionCnt?.cnt).toBe(0);
  });

  it('Bootstrap Password Lifecycle: claim-bootstrap endpoint, existing-store auto-heal, Google Sign-In & OAuth authorize all prevent re-exposure on reload', async () => {
    // 1. POST /api/auth/claim-bootstrap enforces same-origin & permanently hides generated_admin_password on reloads
    const freshEnv: Env = { DB: createMemoryD1(), APP_TITLE: 'Bootstrap Claim Test' };
    const firstMe = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), freshEnv)
    ).json()) as { generated_admin_password: string | null };
    const initialPass = firstMe.generated_admin_password!;
    expect(initialPass).toMatch(/^pp_[0-9a-f]{24}$/);

    const evilClaim = await worker.fetch(
      new Request('http://localhost/api/auth/claim-bootstrap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{}',
      }),
      freshEnv,
    );
    expect(evilClaim.status).toBe(403);

    const claimRes = await worker.fetch(
      new Request('http://localhost/api/auth/claim-bootstrap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: '{}',
      }),
      freshEnv,
    );
    expect(claimRes.status).toBe(200);
    expect((await claimRes.json()) as { ok: boolean; claimed: boolean }).toEqual({ ok: true, claimed: true });

    const reloadMe = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), freshEnv)
    ).json()) as { generated_admin_password: string | null };
    expect(reloadMe.generated_admin_password).toBeNull();

    // Claimed bootstrap password remains usable for login
    const loginRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: JSON.stringify({ password: initialPass }),
      }),
      freshEnv,
    );
    expect(loginRes.status).toBe(200);

    // 2. Existing store auto-heal: pre-existing store data + unclaimed generated_admin_password self-heals on first /api/auth/me
    const legacyDb = createMemoryD1();
    await ensureSchema(legacyDb);
    const nowIso = new Date().toISOString();
    await legacyDb.batch([
      legacyDb
        .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
        .bind('generated_admin_password', 'pp_legacysecret123456789012', nowIso),
      legacyDb
        .prepare(
          `INSERT INTO bank_accounts (bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default, created_at)
           VALUES ('TPB', '970423', 'TPBank', '69238686888', 'PHAM THANH NAM', 'DH', 1, ?)`,
        )
        .bind(nowIso),
    ]);
    invalidateSettingsCache(legacyDb);
    const legacyEnv: Env = { DB: legacyDb, APP_TITLE: 'Legacy Auto-Heal Test' };

    const legacyMe = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), legacyEnv)
    ).json()) as { generated_admin_password: string | null };
    expect(legacyMe.generated_admin_password).toBeNull();
    const claimedFlag = await legacyDb
      .prepare("SELECT value FROM settings WHERE key = 'generated_admin_password_claimed'")
      .first<{ value: string }>();
    expect(claimedFlag?.value).toBe('true');

    // 3. Successful Google Sign-In on a fresh store claims bootstrap password permanently
    const googleEnv: Env = { DB: createMemoryD1(), APP_TITLE: 'Google Claim Test' };
    const googleBefore = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), googleEnv)
    ).json()) as { generated_admin_password: string | null };
    expect(googleBefore.generated_admin_password).toMatch(/^pp_/);

    const gClientId = 'boot-claim.apps.googleusercontent.com';
    const gSigner = await createEphemeralRsaSigner('boot-claim-kid');
    const nowSec = Math.floor(Date.now() / 1000);
    const gJwt = await gSigner.signJwt({
      iss: 'https://accounts.google.com',
      aud: gClientId,
      exp: nowSec + 600,
      iat: nowSec,
      email: 'shopowner@example.com',
      email_verified: true,
    });
    await updateSettings(
      googleEnv.DB,
      {
        google_auth_enabled: true,
        google_client_id: gClientId,
        admin_allowed_emails: ['shopowner@example.com'],
      },
      googleEnv,
    );
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (targetUrl.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
        return new Response(JSON.stringify({ keys: [gSigner.publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    });

    const gLoginRes = await worker.fetch(
      new Request('http://localhost/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: JSON.stringify({ credential: gJwt }),
      }),
      googleEnv,
    );
    expect(gLoginRes.status).toBe(200);
    const googleAfter = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), googleEnv)
    ).json()) as { authenticated: boolean; generated_admin_password: string | null };
    expect(googleAfter.authenticated).toBe(false);
    expect(googleAfter.generated_admin_password).toBeNull();

    // 4. Successful password auth via POST /oauth/authorize claims bootstrap password permanently
    const oauthEnv: Env = { DB: createMemoryD1(), APP_TITLE: 'OAuth Claim Test' };
    const oauthBefore = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), oauthEnv)
    ).json()) as { generated_admin_password: string | null };
    const oauthBootPass = oauthBefore.generated_admin_password!;
    expect(oauthBootPass).toMatch(/^pp_/);

    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({
          client_name: 'Bootstrap Claim MCP Client',
          redirect_uris: ['http://127.0.0.1:5123/cb'],
        }),
      }),
      oauthEnv,
    );
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as { client_id: string };

    const authPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
          'CF-Connecting-IP': '198.51.100.78',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: regJson.client_id,
          redirect_uri: 'http://127.0.0.1:5123/cb',
          code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
          code_challenge_method: 'S256',
          state: 'claim-state',
          resource: 'http://localhost/mcp',
          scope: 'mcp:read',
          password: oauthBootPass,
          decision: 'allow',
        }),
      }),
      oauthEnv,
    );
    expect(authPost.status).toBe(302);

    const oauthAfter = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), oauthEnv)
    ).json()) as { generated_admin_password: string | null };
    expect(oauthAfter.generated_admin_password).toBeNull();
  });
});
