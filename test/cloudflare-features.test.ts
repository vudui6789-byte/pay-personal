import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldInvokeAiFallback } from '../src/worker/ai-classifier';
import worker, { RealtimeHub } from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { parseBankNotification } from '../src/worker/parser';
import { clearAccessJwksCache } from '../src/worker/security';
import { createMemoryD1 } from './helpers/d1-sqlite';

function toBase64Url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${match[1]}`;
}

describe('Cloudflare Workers AI, Durable Objects Realtime, Turnstile & Access', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    clearAccessJwksCache();
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      APP_TITLE: 'Pay Personal Test',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses Workers AI fallback to reject ambiguous false-positives and rescue novel wallet alerts, honoring the Settings toggle', async () => {
    const aiRunMock = vi.fn();
    const aiEnv: Env = {
      ...env,
      AI: { run: aiRunMock } as unknown as Ai,
    };

    // 1. Ambiguous false positive where an unknown app mentions an amount in a non-transaction context
    aiRunMock.mockResolvedValueOnce({
      response: JSON.stringify({
        is_transaction: false,
        transaction_type: 'credit',
        amount: 0,
        reason: 'Thông báo nhắc hạn mức, chưa có giao dịch phát sinh',
      }),
    });

    const spamRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          sender: 'WalletApp',
          message: 'Tài khoản ví của bạn có số tiền 300.000đ đang chờ xác thực OTP',
        }),
      }),
      aiEnv,
    );
    expect(spamRes.status).toBe(200);
    const spamJson = (await spamRes.json()) as { status: string; processed_count: number };
    expect(spamJson.status).toBe('skipped');
    expect(spamJson.processed_count).toBe(0);
    expect(aiRunMock).toHaveBeenCalledTimes(1);

    // 2. Novel wallet wording where regex alone missed, rescued by Workers AI
    aiRunMock.mockResolvedValueOnce({
      response: JSON.stringify({
        is_transaction: true,
        transaction_type: 'credit',
        amount: 150000,
        bank_code: 'MOMO',
        bank_name: 'MoMo',
        order_id: 'DH9901',
        description: 'Khach tra don DH9901',
        reason: 'Nhận tiền thành công vào ví',
      }),
    });

    const rescueRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          sender: 'ShopeePay',
          message: 'Ví đối tác báo hoàn tất thu hộ 150k cho đơn DH9901',
        }),
      }),
      aiEnv,
    );
    const rescueJson = (await rescueRes.json()) as {
      status: string;
      transaction: { amount: number; order_id: string; bank_code: string };
    };
    expect(rescueJson.status).toBe('processed');
    expect(rescueJson.transaction.amount).toBe(150000);
    expect(rescueJson.transaction.order_id).toBe('DH9901');
    expect(rescueJson.transaction.bank_code).toBe('MOMO');

    // 3. Test /api/settings/test-ai endpoint
    aiRunMock.mockResolvedValueOnce({
      response: JSON.stringify({
        is_transaction: false,
        transaction_type: 'credit',
        amount: 0,
        reason: 'Tin nhắn nhắc thanh toán hóa đơn',
      }),
    });
    const testAiRes = await worker.fetch(
      new Request('http://localhost/api/settings/test-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ text: 'Thông báo tiền điện 200.000đ cần đóng trước 20/12' }),
      }),
      aiEnv,
    );
    expect(testAiRes.status).toBe(200);
    const testAiBody = (await testAiRes.json()) as {
      data: { ok: boolean; ai_bound: boolean; used_ai: boolean; parsed: { is_transaction: boolean } };
    };
    expect(testAiBody.data.ok).toBe(true);
    expect(testAiBody.data.ai_bound).toBe(true);
    expect(testAiBody.data.used_ai).toBe(true);
    expect(testAiBody.data.parsed.is_transaction).toBe(false);

    // 4. Disable ai_fallback_enabled in Settings -> AI must NOT be called
    const prevCalls = aiRunMock.mock.calls.length;
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ ai_fallback_enabled: false }),
      }),
      aiEnv,
    );

    const disabledRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          sender: 'ShopeePay',
          message: 'Ví đối tác báo hoàn tất thu hộ 250k cho đơn DH9902',
        }),
      }),
      aiEnv,
    );
    const disabledJson = (await disabledRes.json()) as { status: string };
    expect(disabledJson.status).toBe('skipped');
    expect(aiRunMock.mock.calls.length).toBe(prevCalls);
  });

  it('requires structural anchors to skip Workers AI on known banks and verifies ambiguous known-bank notices via AI', async () => {
    const ambiguousText = 'TPBank thông báo hạn mức chi tiêu thẻ của bạn là 130.000đ';
    expect(
      shouldInvokeAiFallback(
        {
          is_transaction: true,
          bank_code: 'TPB',
          bank_name: 'TPBank',
          amount: 130000,
          transaction_type: 'credit',
          order_id: null,
          reference_code: null,
          account_number: null,
          sender_name: null,
          sender_account: null,
          sender_bank: null,
          transaction_date: null,
          balance_after: null,
          description: ambiguousText,
          raw_fields: {},
        },
        '',
        ambiguousText,
      ),
    ).toBe(true);

    const acbText = 'ACB: TK 10203040 +425.000 VND ND: DH7788';
    const acbParsed = parseBankNotification({ sender: 'ACB', text: acbText });
    expect(shouldInvokeAiFallback(acbParsed, '', acbText)).toBe(false);

    const momoText = 'MoMo: Bạn vừa nhận được 200.000đ từ NGUYEN VAN A';
    const momoParsed = parseBankNotification({ sender: 'MoMo', text: momoText });
    expect(shouldInvokeAiFallback(momoParsed, '', momoText)).toBe(false);

    const aiRunMock = vi.fn().mockResolvedValueOnce({
      response: JSON.stringify({
        is_transaction: false,
        transaction_type: 'credit',
        amount: 0,
        reason: 'Thông báo hạn mức thẻ, không phải biến động số dư',
      }),
    });
    const aiEnv: Env = {
      ...env,
      AI: { run: aiRunMock } as unknown as Ai,
    };
    const ambiguousRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          sender: 'TPBank',
          message: 'TPBank: Tài khoản nhận thông báo hạn mức chi tiêu 130.000 VND',
        }),
      }),
      aiEnv,
    );
    expect(ambiguousRes.status).toBe(200);
    const ambiguousJson = (await ambiguousRes.json()) as { status: string; processed_count: number };
    expect(ambiguousJson.status).toBe('skipped');
    expect(ambiguousJson.processed_count).toBe(0);
    expect(aiRunMock).toHaveBeenCalledTimes(1);
  });

  it('broadcasts transactions through Durable Object RealtimeHub and guards /api/realtime/ws', async () => {
    const sentMessages: string[] = [];
    const mockWs = {
      send: (msg: string) => sentMessages.push(msg),
      close: () => {},
    } as unknown as WebSocket;

    const sqlExecMock = vi.fn().mockReturnValue({ toArray: () => [] });
    const mockDoState = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => {
        void fn();
      },
      storage: { sql: { exec: sqlExecMock } },
      getWebSockets: () => [mockWs],
      acceptWebSocket: () => {},
    } as unknown as DurableObjectState;

    const hub = new RealtimeHub(mockDoState, env);
    const broadcastMock = vi.fn(async (tx) => hub.broadcastTransaction(tx));
    const fetchMock = vi.fn(async () => new Response('ws-proxied', { status: 200 }));

    const rtEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () => ({
          broadcastTransaction: broadcastMock,
          fetch: fetchMock,
        }),
      } as unknown as Env['REALTIME_HUB'],
    };

    // 1. Unauthenticated WS attempt is rejected with 401
    const unauthWs = await worker.fetch(
      new Request('http://localhost/api/realtime/ws', {
        headers: { Upgrade: 'websocket' },
      }),
      rtEnv,
    );
    expect(unauthWs.status).toBe(401);

    // 2. Cross-origin WS attempt is blocked with 403
    const crossOriginWs = await worker.fetch(
      new Request('http://localhost/api/realtime/ws', {
        headers: {
          Upgrade: 'websocket',
          Cookie: sessionCookie,
          Origin: 'https://evil.example',
        },
      }),
      rtEnv,
    );
    expect(crossOriginWs.status).toBe(403);

    // 3. Authenticated same-origin WS request forwards to RealtimeHub DO
    const okWs = await worker.fetch(
      new Request('http://localhost/api/realtime/ws', {
        headers: {
          Upgrade: 'websocket',
          Cookie: sessionCookie,
          Origin: 'http://localhost',
        },
      }),
      rtEnv,
    );
    expect(okWs.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. Ingesting a real transaction broadcasts to RealtimeHub WebSocket clients
    const ingestRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          sender: 'ACB',
          message: 'ACB: TK 10203040 +425.000 VND ND: DH7788 thanh toan',
        }),
      }),
      rtEnv,
    );
    expect(ingestRes.status).toBe(200);
    expect(broadcastMock).toHaveBeenCalledTimes(1);
    expect(sentMessages).toHaveLength(1);
    const parsedWsEvent = JSON.parse(sentMessages[0]) as {
      type: string;
      transaction: { amount: number; order_id: string };
    };
    expect(parsedWsEvent.type).toBe('transaction.created');
    expect(parsedWsEvent.transaction.amount).toBe(425000);
    expect(parsedWsEvent.transaction.order_id).toBe('DH7788');
  });

  it('enforces Cloudflare Turnstile on login when TURNSTILE_SECRET_KEY is configured', async () => {
    const turnstileEnv: Env = {
      ...env,
      TURNSTILE_SITE_KEY: '0x4AAAAAAATestSiteKey',
      TURNSTILE_SECRET_KEY: '0x4AAAAAAATestSecretKey',
    };

    const meRes = await worker.fetch(new Request('http://localhost/api/auth/me'), turnstileEnv);
    const meJson = (await meRes.json()) as {
      turnstile_site_key: string;
      edge_capabilities: { turnstile_configured: boolean; smart_placement: boolean };
    };
    expect(meJson.turnstile_site_key).toBe('0x4AAAAAAATestSiteKey');
    expect(meJson.edge_capabilities.turnstile_configured).toBe(true);
    expect(meJson.edge_capabilities.smart_placement).toBe(true);

    // Missing token -> 403
    const missingRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-admin-password-2026' }),
      }),
      turnstileEnv,
    );
    expect(missingRes.status).toBe(403);

    // Mock Turnstile siteverify response
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        const bodyStr = String(init?.body || '');
        const ok = bodyStr.includes('response=valid-token-abc');
        return new Response(
          JSON.stringify({
            success: ok,
            action: 'login',
            hostname: 'localhost',
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    });

    const badRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-admin-password-2026', turnstile_token: 'bad-token' }),
      }),
      turnstileEnv,
    );
    expect(badRes.status).toBe(403);

    const okRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-admin-password-2026', turnstile_token: 'valid-token-abc' }),
      }),
      turnstileEnv,
    );
    expect(okRes.status).toBe(200);
  });

  it('verifies Cloudflare Access RS256 JWT against team certs endpoint', async () => {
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

    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & {
      kid?: string;
    };
    publicJwk.kid = 'cf-access-key-1';

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://myshop.cloudflareaccess.com/cdn-cgi/access/certs') {
        return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
      }
      return origFetch(input, init);
    });

    const signAccessJwt = async (claims: Record<string, unknown>) => {
      const headerB64 = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'cf-access-key-1' }));
      const payloadB64 = toBase64Url(JSON.stringify(claims));
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        keyPair.privateKey,
        new TextEncoder().encode(`${headerB64}.${payloadB64}`),
      );
      return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
    };

    const accessEnv: Env = {
      ...env,
      CF_ACCESS_TEAM_DOMAIN: 'myshop',
      CF_ACCESS_AUD: 'aud-pay-personal-001',
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = await signAccessJwt({
      iss: 'https://myshop.cloudflareaccess.com',
      aud: ['aud-pay-personal-001'],
      email: 'owner@myshop.vn',
      exp: nowSec + 300,
    });

    const dashRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { 'Cf-Access-Jwt-Assertion': validJwt },
      }),
      accessEnv,
    );
    expect(dashRes.status).toBe(200);

    const meRes = await worker.fetch(
      new Request('http://localhost/api/auth/me', {
        headers: { 'Cf-Access-Jwt-Assertion': validJwt },
      }),
      accessEnv,
    );
    const meJson = (await meRes.json()) as {
      authenticated: boolean;
      access_email: string;
      edge_capabilities: { access_configured: boolean };
    };
    expect(meJson.authenticated).toBe(true);
    expect(meJson.access_email).toBe('owner@myshop.vn');
    expect(meJson.edge_capabilities.access_configured).toBe(true);

    // Wrong AUD -> 401
    const wrongAudJwt = await signAccessJwt({
      iss: 'https://myshop.cloudflareaccess.com',
      aud: ['wrong-aud'],
      email: 'attacker@evil.com',
      exp: nowSec + 300,
    });
    const deniedRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { 'Cf-Access-Jwt-Assertion': wrongAudJwt },
      }),
      accessEnv,
    );
    expect(deniedRes.status).toBe(401);
  });

  it('proxies Google Vietnamese TTS audio on GET /api/tts with auth and validation', async () => {
    const unauthRes = await worker.fetch(
      new Request('http://localhost/api/tts?text=Xin%20chao'),
      env,
    );
    expect(unauthRes.status).toBe(401);

    const emptyRes = await worker.fetch(
      new Request('http://localhost/api/tts?text=', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(emptyRes.status).toBe(400);

    const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02]);
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://translate.googleapis.com/translate_tts')) {
        expect(url).toContain('tl=vi');
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return origFetch(input, init);
    });

    const ttsRes = await worker.fetch(
      new Request(
        'http://localhost/api/tts?voice=google-vi&text=' +
          encodeURIComponent('Đã nhận hai trăm tám mươi bốn nghìn đồng'),
        { headers: { Cookie: sessionCookie } },
      ),
      env,
    );
    expect(ttsRes.status).toBe(200);
    expect(ttsRes.headers.get('content-type')).toBe('audio/mpeg');
    const bytes = new Uint8Array(await ttsRes.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(fakeMp3));

    // Supports multi-sentence text up to 800 characters via Intl.Segmenter chunking
    const mediumText = 'Đã nhận một trăm nghìn đồng từ khách hàng. '.repeat(9).trim(); // ~380 chars
    expect(mediumText.length).toBeGreaterThan(300);
    expect(mediumText.length).toBeLessThan(800);
    const longOkRes = await worker.fetch(
      new Request(`http://localhost/api/tts?voice=google-vi&text=${encodeURIComponent(mediumText)}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(longOkRes.status).toBe(200);

    // Rejects > 800 characters
    const tooLongRes = await worker.fetch(
      new Request(`http://localhost/api/tts?voice=google-vi&text=${encodeURIComponent('a'.repeat(801))}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(tooLongRes.status).toBe(400);
  });
});
