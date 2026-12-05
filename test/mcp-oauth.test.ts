import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function loginAndGetCookie(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${match[1]}`;
}

function extractHiddenInput(html: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = html.match(new RegExp(`name="${escaped}"\\s+value="([^"]*)"`));
  return m ? m[1] : '';
}

describe('MCP OAuth 2.1 + PKCE Server', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Shop',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves RFC 9728 / RFC 8414 / OIDC discovery metadata with CORS *', async () => {
    const pr = await worker.fetch(
      new Request('https://pay.example.com/.well-known/oauth-protected-resource'),
      env,
    );
    expect(pr.status).toBe(200);
    expect(pr.headers.get('access-control-allow-origin')).toBe('*');
    const prJson = (await pr.json()) as Record<string, unknown>;
    expect(prJson).toEqual({
      resource: 'https://pay.example.com',
      authorization_servers: ['https://pay.example.com'],
      scopes_supported: ['mcp:read', 'mcp:write'],
      bearer_methods_supported: ['header'],
      resource_documentation: 'https://pay.example.com/#mcp',
    });

    const prMcp = await worker.fetch(
      new Request('https://pay.example.com/.well-known/oauth-protected-resource/mcp'),
      env,
    );
    expect(prMcp.status).toBe(200);

    const asRes = await worker.fetch(
      new Request('https://pay.example.com/.well-known/oauth-authorization-server'),
      env,
    );
    expect(asRes.status).toBe(200);
    expect(asRes.headers.get('access-control-allow-origin')).toBe('*');
    const asJson = (await asRes.json()) as Record<string, unknown>;
    expect(asJson).toMatchObject({
      issuer: 'https://pay.example.com',
      authorization_endpoint: 'https://pay.example.com/oauth/authorize',
      token_endpoint: 'https://pay.example.com/oauth/token',
      registration_endpoint: 'https://pay.example.com/oauth/register',
      revocation_endpoint: 'https://pay.example.com/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ['mcp:read', 'mcp:write'],
    });

    const oidc = await worker.fetch(
      new Request('https://pay.example.com/.well-known/openid-configuration'),
      env,
    );
    expect(oidc.status).toBe(200);
    expect(((await oidc.json()) as { issuer: string }).issuer).toBe('https://pay.example.com');

    const opt = await worker.fetch(
      new Request('https://pay.example.com/oauth/token', { method: 'OPTIONS' }),
      env,
    );
    expect(opt.status).toBe(204);
    expect(opt.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('validates DCR redirect_uris strictly, rejects unsafe schemes/private IPs, and rate-limits by IP', async () => {
    const invalidCases = [
      ['javascript:alert(1)'],
      ['https://10.0.0.1/cb'],
      ['https://127.0.0.1/cb'],
      ['http://evil.example/cb'],
      ['https://chatgpt.com/cb#frag'],
      ['https://user:pass@chatgpt.com/cb'],
    ];

    for (const redirectUris of invalidCases) {
      const res = await worker.fetch(
        new Request('https://pay.example.com/oauth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
          body: JSON.stringify({ client_name: 'Bad Client', redirect_uris: redirectUris }),
        }),
        env,
      );
      expect(res.status).toBe(400);
    }

    const okRes = await worker.fetch(
      new Request('https://pay.example.com/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '5.6.7.8' },
        body: JSON.stringify({
          client_name: 'ChatGPT Connector',
          redirect_uris: [
            'https://chatgpt.com/connector_platform_oauth_redirect',
            'http://127.0.0.1:4321/callback',
          ],
        }),
      }),
      env,
    );
    expect(okRes.status).toBe(201);
    const okJson = (await okRes.json()) as { client_id: string; redirect_uris: string[] };
    expect(okJson.client_id.startsWith('dcr_')).toBe(true);
    expect(okJson.redirect_uris).toHaveLength(2);

    // Rate limit test on same IP (8 allowed in window, 9th returns 429)
    for (let i = 0; i < 7; i += 1) {
      const r = await worker.fetch(
        new Request('https://pay.example.com/oauth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '5.6.7.8' },
          body: JSON.stringify({
            client_name: `Client ${i}`,
            redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          }),
        }),
        env,
      );
      expect(r.status).toBe(201);
    }
    const blocked = await worker.fetch(
      new Request('https://pay.example.com/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '5.6.7.8' },
        body: JSON.stringify({
          client_name: 'Client 9',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        }),
      }),
      env,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
  });

  it('completes DCR + password consent + PKCE S256 exchange, blocks code replay, rotates refresh tokens, and revokes sessions', async () => {
    // 1. Register client (public PKCE)
    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Codex <script>alert(1)</script>',
          redirect_uris: ['http://127.0.0.1:4321/callback'],
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    const verifier = 'verifier_abcdefghijklmnopqrstuvwxyz_0123456789_ABCD';
    const challenge = await pkceChallenge(verifier);
    const redirectUri = 'http://127.0.0.1:4321/callback';

    // 2. GET /oauth/authorize (unauthenticated -> password prompt, strict CSP, HTML escaped)
    const authUrl = new URL('http://localhost/oauth/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-state');
    authUrl.searchParams.set('resource', 'http://localhost/mcp');

    const getAuth = await worker.fetch(new Request(authUrl.toString()), env);
    expect(getAuth.status).toBe(200);
    const csp = getAuth.headers.get('content-security-policy') || '';
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(getAuth.headers.get('referrer-policy')).toBe('same-origin');
    const html = await getAuth.text();
    expect(html).toContain('Codex &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('name="password"');
    expect(html).toContain('mcp:read');
    expect(html).toContain('mcp:read mcp:write');

    // Wrong password -> 401
    const badPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'xyz-state',
          resource: 'http://localhost/mcp',
          scope: 'mcp:read mcp:write',
          password: 'wrong-password',
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(badPost.status).toBe(401);

    // Cross-origin POST -> 403
    const crossOriginPost = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://evil.example',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(crossOriginPost.status).toBe(403);

    // Origin: null with cross-site or missing Sec-Fetch-Site -> 403; Origin: null with Sec-Fetch-Site: same-origin -> 302
    const nullOriginCross = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'null',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(nullOriginCross.status).toBe(403);

    const nullOriginNoFetchSite = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'null',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(nullOriginNoFetchSite.status).toBe(403);

    const nullOriginSameSite = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'null',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(nullOriginSameSite.status).toBe(302);
    expect(new URL(nullOriginSameSite.headers.get('location')!).searchParams.get('code')).toBeTruthy();

    // Deny decision -> 302 with error=access_denied
    const denyRes = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'xyz-state',
          decision: 'deny',
        }),
      }),
      env,
    );
    expect(denyRes.status).toBe(302);
    const denyLoc = new URL(denyRes.headers.get('location')!);
    expect(denyLoc.searchParams.get('error')).toBe('access_denied');
    expect(denyLoc.searchParams.get('state')).toBe('xyz-state');
    expect(denyLoc.searchParams.get('iss')).toBe('http://localhost');

    // Valid password allow -> 302 with code, state, iss
    const allowRes = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'xyz-state',
          resource: 'http://localhost/mcp',
          scope: 'mcp:read mcp:write',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(allowRes.status).toBe(302);
    const allowLoc = new URL(allowRes.headers.get('location')!);
    const code = allowLoc.searchParams.get('code') || '';
    expect(code.startsWith('mcp_code_')).toBe(true);
    expect(allowLoc.searchParams.get('state')).toBe('xyz-state');
    expect(allowLoc.searchParams.get('iss')).toBe('http://localhost');

    // 3. Exchange code -> token pair
    const tokRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(tokRes.status).toBe(200);
    expect(tokRes.headers.get('access-control-allow-origin')).toBe('*');
    const tokJson = (await tokRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
      scope: string;
    };
    expect(tokJson.access_token.startsWith('mcp_oa_')).toBe(true);
    expect(tokJson.refresh_token.startsWith('mcp_rt_')).toBe(true);
    expect(tokJson.token_type).toBe('Bearer');
    expect(tokJson.expires_in).toBe(2592000);
    expect(tokJson.scope).toBe('mcp:read mcp:write');

    // 4. Single-use code replay MUST fail
    const replayRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(replayRes.status).toBe(400);

    // 5. Refresh token rotation
    const refRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokJson.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(refRes.status).toBe(200);
    const refJson = (await refRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(refJson.access_token).not.toBe(tokJson.access_token);
    expect(refJson.refresh_token).not.toBe(tokJson.refresh_token);

    // 6. Admin session listing (never exposes hashes)
    const listRes = await worker.fetch(
      new Request('http://localhost/api/mcp/oauth/sessions', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { data: Array<Record<string, unknown>> };
    expect(listJson.data).toHaveLength(1);
    const sessionId = Number(listJson.data[0].id);
    expect(listJson.data[0].client_id).toBe(clientId);
    expect(listJson.data[0].scope).toBe('mcp:read mcp:write');
    expect(listJson.data[0].access_token_hash).toBeUndefined();
    expect(listJson.data[0].refresh_token_hash).toBeUndefined();

    // Old refresh_token replay MUST fail and immediately revoke the entire grant (F-004)
    const oldRefReplay = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokJson.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(oldRefReplay.status).toBe(400);

    // 7. Revoke via /oauth/revoke (idempotent per RFC 7009), then verify session list is empty & rotated refresh fails
    const revokeRes = await worker.fetch(
      new Request('http://localhost/oauth/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refJson.access_token }),
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);

    const listAfterRevoke = await worker.fetch(
      new Request('http://localhost/api/mcp/oauth/sessions', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(((await listAfterRevoke.json()) as { data: unknown[] }).data).toHaveLength(0);

    const refAfterRevoke = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refJson.refresh_token,
          client_id: clientId,
        }),
      }),
      env,
    );
    expect(refAfterRevoke.status).toBe(400);

    // Also verify Admin DELETE /api/mcp/oauth/sessions/:id works cleanly
    const delNonExistent = await worker.fetch(
      new Request(`http://localhost/api/mcp/oauth/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(delNonExistent.status).toBe(200);
    expect(((await delNonExistent.json()) as { ok: boolean; data: unknown[] }).ok).toBe(true);
  });

  it('supports CIMD metadata resolution, RFC 8252 loopback dynamic ports, Admin CSRF consent, and Admin session revocation', async () => {
    const cimdUrl = 'https://chatgpt.com/oauth/codex/client.json';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          client_id: cimdUrl,
          client_name: 'Codex CLI',
          redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const verifier = 'cimd_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';
    const challenge = await pkceChallenge(verifier);
    const dynamicLoopbackRedirect = 'http://127.0.0.1:54321/callback';

    const authUrl = new URL('http://localhost/oauth/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', cimdUrl);
    authUrl.searchParams.set('redirect_uri', dynamicLoopbackRedirect);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const getConsent = await worker.fetch(
      new Request(authUrl.toString(), { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(getConsent.status).toBe(200);
    expect((fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.redirect).toBe('manual');
    const html = await getConsent.text();
    expect(html).toContain('Phiên Quản trị viên đang hoạt động');
    expect(html).toContain('Codex CLI');
    const csrfToken = extractHiddenInput(html, 'csrf_token');
    expect(csrfToken).toContain('.');

    // Mock fetch again for POST /oauth/authorize CIMD lookup
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          client_id: cimdUrl,
          client_name: 'Codex CLI',
          redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const postConsent = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: sessionCookie,
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: cimdUrl,
          redirect_uri: dynamicLoopbackRedirect,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          csrf_token: csrfToken,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(postConsent.status).toBe(302);
    const code = new URL(postConsent.headers.get('location')!).searchParams.get('code')!;
    expect(code.startsWith('mcp_code_')).toBe(true);

    // Exchange code (wrong verifier must fail and burn code, so test valid verifier)
    const tokRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: dynamicLoopbackRedirect,
          client_id: cimdUrl,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { scope: string };
    expect(tokJson.scope).toBe('mcp:read');

    // Admin lists and deletes the session
    const listRes = await worker.fetch(
      new Request('http://localhost/api/mcp/oauth/sessions', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const sessions = ((await listRes.json()) as { data: Array<{ id: number; client_name: string }> }).data;
    expect(sessions).toHaveLength(1);
    expect(sessions[0].client_name).toBe('Codex CLI');

    const delRes = await worker.fetch(
      new Request(`http://localhost/api/mcp/oauth/sessions/${sessions[0].id}`, {
        method: 'DELETE',
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { ok: boolean; data: unknown[] };
    expect(delJson.ok).toBe(true);
    expect(delJson.data).toHaveLength(0);

    // Reject 3xx redirects from CIMD metadata URLs without throwing in workerd
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: 'https://evil.example/client.json' } }),
    );
    const redirectedCimd = await worker.fetch(
      new Request(authUrl.toString(), { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(redirectedCimd.status).toBe(400);
  });

  it('falls back to well-known ChatGPT CIMD metadata when WAF returns 403, while rejecting evil redirect_uri and unknown domains', async () => {
    const challenge = await pkceChallenge('cimd_waf_fallback_verifier_1234567890_abcdefghij');
    const chatgptClientId = 'https://chatgpt.com/oauth/client.json';

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    const okUrl = new URL('https://pay.example.com/oauth/authorize');
    okUrl.searchParams.set('response_type', 'code');
    okUrl.searchParams.set('client_id', chatgptClientId);
    okUrl.searchParams.set('redirect_uri', 'https://chatgpt.com/connector_platform_oauth_redirect');
    okUrl.searchParams.set('code_challenge', challenge);
    okUrl.searchParams.set('code_challenge_method', 'S256');

    const okRes = await worker.fetch(new Request(okUrl.toString(), { headers: { Cookie: sessionCookie } }), env);
    expect(okRes.status).toBe(200);
    const okHtml = await okRes.text();
    expect(okHtml).toContain('ChatGPT');
    expect(okHtml).toContain('CIMD (HTTPS Metadata)');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    const evilRedirectUrl = new URL('https://pay.example.com/oauth/authorize');
    evilRedirectUrl.searchParams.set('response_type', 'code');
    evilRedirectUrl.searchParams.set('client_id', chatgptClientId);
    evilRedirectUrl.searchParams.set('redirect_uri', 'https://evil.example/cb');
    evilRedirectUrl.searchParams.set('code_challenge', challenge);
    evilRedirectUrl.searchParams.set('code_challenge_method', 'S256');

    const evilRes = await worker.fetch(
      new Request(evilRedirectUrl.toString(), { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(evilRes.status).toBe(400);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    const unknownUrl = new URL('https://pay.example.com/oauth/authorize');
    unknownUrl.searchParams.set('response_type', 'code');
    unknownUrl.searchParams.set('client_id', 'https://unknown.example/oauth/client.json');
    unknownUrl.searchParams.set('redirect_uri', 'https://unknown.example/cb');
    unknownUrl.searchParams.set('code_challenge', challenge);
    unknownUrl.searchParams.set('code_challenge_method', 'S256');

    const unknownRes = await worker.fetch(
      new Request(unknownUrl.toString(), { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(unknownRes.status).toBe(400);
  });

  it('rejects /oauth/authorize when mcp_enabled is false and rejects invalid PKCE or resource', async () => {
    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Test Client',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        }),
      }),
      env,
    );
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };
    const challenge = await pkceChallenge('verifier_abcdefghijklmnopqrstuvwxyz_0123456789_ABCD');

    // Bad resource
    const badResource = await worker.fetch(
      new Request(
        `https://pay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/connector_platform_oauth_redirect')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://evil.example/mcp')}`,
      ),
      env,
    );
    expect(badResource.status).toBe(400);

    // Disable MCP
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ mcp_enabled: false }),
      }),
      env,
    );

    const disabledAuth = await worker.fetch(
      new Request(
        `https://pay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/connector_platform_oauth_redirect')}&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
      env,
    );
    expect(disabledAuth.status).toBe(403);
    expect(await disabledAuth.text()).toContain('Cổng MCP đang tạm tắt');
  });

  it('enforces client_secret_post, rejects invalid PKCE verifier (burning code), and gates admin OAuth session endpoints', async () => {
    // Admin session endpoints require admin auth
    const unauthList = await worker.fetch(new Request('http://localhost/api/mcp/oauth/sessions'), env);
    expect(unauthList.status).toBe(401);

    const regRes = await worker.fetch(
      new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Confidential Client',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          token_endpoint_auth_method: 'client_secret_post',
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } = (await regRes.json()) as {
      client_id: string;
      client_secret: string;
    };
    expect(clientSecret.startsWith('dcs_')).toBe(true);

    const verifier = 'confidential_verifier_abcdefghijklmnopqrstuvwxyz_012345';
    const challenge = await pkceChallenge(verifier);
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';

    const authRes = await worker.fetch(
      new Request('http://localhost/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://localhost',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    // Wrong client_secret -> 401 invalid_client
    const wrongSecret = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: 'dcs_wrong',
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(wrongSecret.status).toBe(401);

    // Wrong code_verifier -> 400 invalid_grant (and consumes code)
    const wrongVerifier = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: 'wrong_verifier_abcdefghijklmnopqrstuvwxyz_0123456789',
        }),
      }),
      env,
    );
    expect(wrongVerifier.status).toBe(400);

    // Subsequent exchange with valid verifier fails because failed attempt burned the single-use code
    const burnedRes = await worker.fetch(
      new Request('http://localhost/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(burnedRes.status).toBe(400);
  });

  it('enforces full E2E cross-module flow: DCR -> PKCE mcp:read -> POST /mcp read/write gating -> Admin revoke -> 401 WWW-Authenticate', async () => {
    // 1. Register client via POST /oauth/register
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const regRes = await worker.fetch(
      new Request('https://pay.example.com/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'E2E ChatGPT Connector',
          redirect_uris: [redirectUri],
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 2. Authorize with scope="mcp:read" on /oauth/authorize
    const verifier = 'e2e_pkce_verifier_0123456789_abcdefghijklmnopqrstuvwxyz';
    const challenge = await pkceChallenge(verifier);
    const authRes = await worker.fetch(
      new Request('https://pay.example.com/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://pay.example.com',
        },
        body: new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'e2e-state',
          resource: 'https://pay.example.com/mcp',
          scope: 'mcp:read',
          password: env.ADMIN_PASSWORD!,
          decision: 'allow',
        }),
      }),
      env,
    );
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    expect(code.startsWith('mcp_code_')).toBe(true);

    // 3. Exchange PKCE S256 code on /oauth/token
    const tokRes = await worker.fetch(
      new Request('https://pay.example.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as { access_token: string; scope: string };
    expect(tokJson.access_token.startsWith('mcp_oa_')).toBe(true);
    expect(tokJson.scope).toBe('mcp:read');

    // Ensure settings.mcp_allow_write is explicitly true
    const settingsPut = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ mcp_allow_write: true }),
      }),
      env,
    );
    expect(settingsPut.status).toBe(200);

    // 4a. Read tool (get_shop_settings) SUCCEEDS (200) and returns can_write: false
    const readToolRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${tokJson.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_shop_settings', arguments: {} },
        }),
      }),
      env,
    );
    expect(readToolRes.status).toBe(200);
    const readToolJson = (await readToolRes.json()) as {
      result: { isError?: boolean; structuredContent: { can_write: boolean; mcp_allow_write: boolean } };
    };
    expect(readToolJson.result.isError).toBeFalsy();
    expect(readToolJson.result.structuredContent.mcp_allow_write).toBe(true);
    expect(readToolJson.result.structuredContent.can_write).toBe(false);

    // 4b. Write tool (configure_receipt_style) is REJECTED (isError: true) even when settings.mcp_allow_write is true
    const writeToolRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${tokJson.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'configure_receipt_style', arguments: { template: 'dark_vip' } },
        }),
      }),
      env,
    );
    expect(writeToolRes.status).toBe(200);
    const writeToolJson = (await writeToolRes.json()) as {
      result: { isError: boolean; structuredContent: { error: string } };
    };
    expect(writeToolJson.result.isError).toBe(true);
    expect(writeToolJson.result.structuredContent.error).toContain('mcp:read');

    // 4c. Token minted for https://pay.example.com/mcp is rejected with 401 + WWW-Authenticate on a different resource origin
    const wrongOriginRes = await worker.fetch(
      new Request('https://other.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${tokJson.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'get_shop_settings', arguments: {} },
        }),
      }),
      env,
    );
    expect(wrongOriginRes.status).toBe(401);
    expect(wrongOriginRes.headers.get('www-authenticate') || '').toContain(
      'resource_metadata="https://other.example.com/.well-known/oauth-protected-resource"',
    );

    // 5. Revoke session via Admin DELETE /api/mcp/oauth/sessions/:id -> subsequent POST /mcp returns 401 with WWW-Authenticate
    const listRes = await worker.fetch(
      new Request('http://localhost/api/mcp/oauth/sessions', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const sessions = ((await listRes.json()) as { data: Array<{ id: number; client_id: string }> }).data;
    const targetSession = sessions.find((s) => s.client_id === clientId);
    expect(targetSession).toBeDefined();

    const delRes = await worker.fetch(
      new Request(`http://localhost/api/mcp/oauth/sessions/${targetSession!.id}`, {
        method: 'DELETE',
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(delRes.status).toBe(200);

    const afterRevokeRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${tokJson.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_shop_settings', arguments: {} },
        }),
      }),
      env,
    );
    expect(afterRevokeRes.status).toBe(401);
    const wwwAuth = afterRevokeRes.headers.get('www-authenticate') || '';
    expect(wwwAuth).toContain('Bearer ');
    expect(wwwAuth).toContain('resource_metadata="https://pay.example.com/.well-known/oauth-protected-resource"');
  });
});
