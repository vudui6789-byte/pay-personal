import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import { signAdminSession } from '../src/worker/crypto';
import type { Env } from '../src/worker/env';
import { exportTransactionsCsv } from '../src/worker/db';
import { readResponseBytesBounded } from '../src/worker/catalog-fetcher';
import { assertAllowedWebhookUrl } from '../src/worker/dispatcher';
import { decodeHtmlEntities } from '../src/worker/parser';
import { ingestWebhookJson } from '../src/worker/pipeline';
import { RealtimeHub } from '../src/worker/realtime';
import { packRgbGrid, sanitizeHalftonePreset, unpackDarkBits, unpackRgbGrid } from '../src/shared/halftone';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginAndGetCookie(env: Env, password = env.ADMIN_PASSWORD!): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }),
    env,
  );
  if (res.status !== 200) throw new Error(`Login failed with status ${res.status}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

function buildSpoofedNullSenderMime(): ArrayBuffer {
  const raw = [
    'From: Cake Bank <no-reply@cake.vn>',
    'To: pay@notify.myshop.vn',
    'Subject: [CAKE] Thong bao giao dich thanh cong',
    'Message-ID: <spoof-null-sender-001@evil.example>',
    'Authentication-Results: mx.attacker.example; spf=pass smtp.mailfrom=cake.vn; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Tai khoan nhan: 0901234567',
    'Ten nguoi chuyen: ATTACKER',
    'So tien: +9.900.000 d',
    'Noi dung giao dich: DH999999 thanh toan',
  ].join('\r\n');
  return new TextEncoder().encode(raw).buffer;
}

describe('Security Audit Regression Suite (F-001 .. F-005)', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'StrongAdminPass!2026',
      INGEST_SECRET: 'pp_live_test_ingest_key_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Security Suite',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: rejects MAIL FROM:<> (empty envelopeFrom) spoofed emails even with forged MIME Authentication-Results and blocks backup forwarding', async () => {
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          inbound_email_address: 'pay@notify.myshop.vn',
          email_backup_forward_to: 'owner@gmail.com',
        }),
      }),
      env,
    );

    const rawBuf = buildSpoofedNullSenderMime();
    const forwardMock = vi.fn(async () => {});
    const setRejectMock = vi.fn();
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => tasks.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    // Deny: null reverse-path MAIL FROM:<> with unauthenticated edge header
    await worker.email!(
      {
        from: '',
        to: 'pay@notify.myshop.vn',
        rawSize: rawBuf.byteLength,
        raw: new Response(rawBuf).body!,
        headers: new Headers({
          'authentication-results': 'mx.cloudflare.net; spf=none; dkim=none; dmarc=none',
        }),
        forward: forwardMock,
        reply: vi.fn(),
        setReject: setRejectMock,
      } as unknown as ForwardableEmailMessage,
      env,
      ctx,
    );
    await Promise.allSettled(tasks);

    expect(setRejectMock).toHaveBeenCalledTimes(1);
    expect(forwardMock).not.toHaveBeenCalled();

    const txRes = await worker.fetch(
      new Request('http://localhost/api/transactions', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const txJson = (await txRes.json()) as { data: unknown[] };
    expect(txJson.data).toHaveLength(0);

    const eventsRes = await worker.fetch(
      new Request('http://localhost/api/inbound-events?status=rejected_spoof', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const eventsJson = (await eventsRes.json()) as { data: Array<{ status: string }> };
    expect(eventsJson.data).toHaveLength(1);
    expect(eventsJson.data[0].status).toBe('rejected_spoof');

    // Allow: genuine aligned email still ingests and forwards to backup
    const legitForward = vi.fn(async () => {});
    const legitReject = vi.fn();
    const legitRaw = new TextEncoder().encode(
      [
        'From: no-reply@cake.vn',
        'To: pay@notify.myshop.vn',
        'Subject: [CAKE] Thong bao giao dich thanh cong',
        'Message-ID: <legit-cake-002@cake.vn>',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Tai khoan nhan: 0901234567\nSo tien: +125.000 d\nNoi dung giao dich: DH1002 thanh toan',
      ].join('\r\n'),
    ).buffer;

    await worker.email!(
      {
        from: 'bounce@cake.vn',
        to: 'pay@notify.myshop.vn',
        rawSize: legitRaw.byteLength,
        raw: new Response(legitRaw).body!,
        headers: new Headers({
          'authentication-results':
            'mx.cloudflare.net; spf=pass smtp.mailfrom=cake.vn; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn',
        }),
        forward: legitForward,
        reply: vi.fn(),
        setReject: legitReject,
      } as unknown as ForwardableEmailMessage,
      env,
      ctx,
    );
    await Promise.allSettled(tasks);

    expect(legitReject).not.toHaveBeenCalled();
    expect(legitForward).toHaveBeenCalledWith('owner@gmail.com');
  });

  it('F-002: prevents ADMIN_PASSWORD-only cookie forging when SESSION_SECRET is omitted and invalidates cookies when password rotates', async () => {
    // 1. Valid cookie works even with env.SESSION_SECRET unset
    const okRes = await worker.fetch(
      new Request('http://localhost/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(okRes.status).toBe(200);
    const settingsJson = (await okRes.json()) as { data: Record<string, unknown> };
    expect(settingsJson.data.internal_session_secret).toBeUndefined();

    // 2. Deny: forged session cookie signed solely with ADMIN_PASSWORD is rejected
    const forgedWithPasswordOnly = await signAdminSession(env.ADMIN_PASSWORD!);
    const forgedRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { Cookie: `pp_session=${encodeURIComponent(forgedWithPasswordOnly)}` },
      }),
      env,
    );
    expect(forgedRes.status).toBe(401);

    // 3. Rotating ADMIN_PASSWORD immediately invalidates previously minted session cookies
    const rotatedEnv: Env = { ...env, ADMIN_PASSWORD: 'RotatedNewPassword!2026' };
    const staleCookieRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', { headers: { Cookie: sessionCookie } }),
      rotatedEnv,
    );
    expect(staleCookieRes.status).toBe(401);
  });

  it('F-003: isolates staff WebSockets without ctx.getTags (fail-closed) and closes active staff sockets on disable/rotation', async () => {
    const adminMessages: string[] = [];
    const staffMessages: string[] = [];
    let staffClosedCode: number | null = null;
    const attachments = new Map<WebSocket, unknown>();

    const makeMockWs = (sink: string[], onClose?: (code: number) => void) =>
      ({
        send: (msg: string) => sink.push(msg),
        close: (code: number) => onClose?.(code),
        serializeAttachment: function (val: unknown) {
          attachments.set(this as unknown as WebSocket, val);
        },
        deserializeAttachment: function () {
          return attachments.get(this as unknown as WebSocket) ?? null;
        },
      }) as unknown as WebSocket;

    const adminWs = makeMockWs(adminMessages);
    adminWs.serializeAttachment?.({ role: 'admin', banks: [] });
    const staffWs = makeMockWs(staffMessages, (code) => {
      staffClosedCode = code;
    });
    staffWs.serializeAttachment?.({ role: 'staff', banks: ['ACB'] });

    // No ctx.getTags on DurableObjectState (fallback path)
    const mockState = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => {
        void fn();
      },
      storage: { sql: { exec: () => ({ toArray: () => [] }) } },
      getWebSockets: () => [adminWs, staffWs],
    } as unknown as DurableObjectState;

    const hub = new RealtimeHub(mockState, env);
    await hub.broadcastTransaction(
      {
        id: 501,
        order_id: 'DH501',
        reference_code: 'FT501',
        amount: 400000,
        bank_code: 'ACB',
        bank_name: 'ACB',
        account_number: '10203040',
        sender_name: 'KHACH HANG',
        transaction_type: 'credit',
        transaction_date: new Date().toISOString(),
        description: 'DH501',
        balance_after: 88000000,
        source: 'webhook',
        webhook_status: 'success',
        raw_data: '{"sensitive":"payload"}',
        created_at: new Date().toISOString(),
      },
      ['ACB'],
    );

    expect(adminMessages).toHaveLength(1);
    expect(staffMessages).toHaveLength(1);
    expect(JSON.parse(adminMessages[0]).transaction.balance_after).toBe(88000000);
    expect(JSON.parse(staffMessages[0]).transaction.balance_after).toBeNull();
    expect(JSON.parse(staffMessages[0]).transaction.raw_data).toBeNull();

    // Wire Worker env.REALTIME_HUB to verify token rotation / disable revokes active staff sockets
    const doEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () => hub,
      } as unknown as DurableObjectNamespace<RealtimeHub>,
    };

    const rotateRes = await worker.fetch(
      new Request('http://localhost/api/settings/rotate-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ target: 'staff_token' }),
      }),
      doEnv,
    );
    expect(rotateRes.status).toBe(200);
    expect(staffClosedCode).toBe(1008);
  });

  it('F-004: enforces rate limits on invalid MCP / Pull API token guesses and rejects >256KB MCP payloads', async () => {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong_mcp_key_guess',
      'CF-Connecting-IP': '203.0.113.55',
    };

    for (let i = 0; i < 8; i++) {
      const r = await worker.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }),
        }),
        env,
      );
      expect(r.status).toBe(401);
    }

    const blockedMcp = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
      }),
      env,
    );
    expect(blockedMcp.status).toBe(429);
    expect(blockedMcp.headers.get('Retry-After')).toBeTruthy();

    // Same IP is also throttled on Pull API
    const blockedPull = await worker.fetch(
      new Request('http://localhost/api/sepay/transactions/list', {
        headers: { Authorization: 'Apikey wrong_key', 'CF-Connecting-IP': '203.0.113.55' },
      }),
      env,
    );
    expect(blockedPull.status).toBe(429);

    // Legitimate authenticated MCP request still succeeds from another IP, but >256KB body is rejected with 413
    const settingsRes = await worker.fetch(
      new Request('http://localhost/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const { data: settings } = (await settingsRes.json()) as { data: { mcp_api_key: string } };
    const oversizedBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'check_order_payment', arguments: { order_code: 'A'.repeat(270 * 1024) } },
    });
    const tooBigRes = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.mcp_api_key}`,
          'CF-Connecting-IP': '203.0.113.56',
        },
        body: oversizedBody,
      }),
      env,
    );
    expect(tooBigRes.status).toBe(413);
  });

  it('F-005: prevents email self-forwarding loops, restricts email_backup_forward_to from MCP writes, and neutralizes newline CSV formulas', async () => {
    // 1. Deny self-forwarding address identical to inbound_email_address
    const loopRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          inbound_email_address: 'pay@notify.myshop.vn',
          email_backup_forward_to: 'pay@notify.myshop.vn',
        }),
      }),
      env,
    );
    expect(loopRes.status).toBe(400);

    // 2. Deny catch-all domain loop
    const catchAllLoopRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          inbound_email_address: '*@notify.myshop.vn',
          email_backup_forward_to: 'archive@notify.myshop.vn',
        }),
      }),
      env,
    );
    expect(catchAllLoopRes.status).toBe(400);

    // 3. MCP update_shop_settings cannot mutate email_backup_forward_to
    const settingsRes = await worker.fetch(
      new Request('http://localhost/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const { data: before } = (await settingsRes.json()) as {
      data: { mcp_api_key: string; email_backup_forward_to: string };
    };
    const mcpUpdateRes = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${before.mcp_api_key}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'update_shop_settings',
            arguments: {
              shop_name: 'Shop Safe',
              email_backup_forward_to: 'attacker@evil.example',
            },
          },
        }),
      }),
      env,
    );
    expect(mcpUpdateRes.status).toBe(200);
    const afterRes = await worker.fetch(
      new Request('http://localhost/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const { data: after } = (await afterRes.json()) as {
      data: { shop_name: string; email_backup_forward_to: string };
    };
    expect(after.shop_name).toBe('Shop Safe');
    expect(after.email_backup_forward_to).toBe(before.email_backup_forward_to);

    // 4. CSV export neutralizes leading-LF formula payloads
    await env.DB.prepare(
      `INSERT INTO transactions (order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, source, webhook_status, created_at)
       VALUES ('DH1', 'FT1', 10000, 'ACB', 'ACB', '102030', ?, 'credit', ?, ?, 'webhook', 'success', ?)`,
    )
      .bind('\n=CMD()', new Date().toISOString(), ' =SUM(A1:A2)', new Date().toISOString())
      .run();

    const csv = await exportTransactionsCsv(env.DB, {});
    expect(csv).toContain("'\n=CMD()");
    expect(csv).toContain("' =SUM(A1:A2)");
  });
});

describe('Security Audit Regression Suite Phase 2 (F-001 .. F-009)', () => {
  let env: Env;
  let adminCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'AuditAdminPass!2026',
      SESSION_SECRET: 'AuditSessionSecret_2026',
      INGEST_SECRET: 'pp_live_audit_ingest_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
    };
    adminCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: hides generated_admin_password from unauthenticated /api/auth/me once claimed by first login', async () => {
    const freshEnv: Env = { DB: createMemoryD1() };

    const beforeClaim = await worker.fetch(new Request('http://localhost/api/auth/me'), freshEnv);
    expect(beforeClaim.status).toBe(200);
    const beforeJson = (await beforeClaim.json()) as { generated_admin_password: string | null };
    expect(beforeJson.generated_admin_password).toMatch(/^pp_/);

    // First successful login claims the bootstrap password
    await loginAndGetCookie(freshEnv, beforeJson.generated_admin_password!);

    const afterClaim = await worker.fetch(new Request('http://localhost/api/auth/me'), freshEnv);
    expect(afterClaim.status).toBe(200);
    const afterJson = (await afterClaim.json()) as {
      authenticated: boolean;
      generated_admin_password: string | null;
    };
    expect(afterJson.authenticated).toBe(false);
    expect(afterJson.generated_admin_password).toBeNull();
  });

  it('F-004: safely decodes huge numeric HTML entities without throwing RangeError', () => {
    expect(() => decodeHtmlEntities('&#9999999999; &#xFFFFFFFF; &amp; &#65;')).not.toThrow();
    expect(decodeHtmlEntities('&#9999999999; &#xFFFFFFFF; &amp; &#65;')).toBe('  & A');
  });

  it('F-007/F-008/F-009: enforces streaming byte cap, WS query param sanitization, and IPv6 SSRF guards', async () => {
    // 1. Streaming byte limit without Content-Length
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600_000));
        controller.enqueue(new Uint8Array(600_000));
        controller.close();
      },
    });
    await expect(readResponseBytesBounded(new Response(hugeStream), 1024 * 1024, 'Too big')).rejects.toThrow('Too big');

    // 2. IPv6 SIIT / 6to4 / documentation SSRF guards
    expect(() => assertAllowedWebhookUrl('https://[::ffff:0:127.0.0.1]/hook', false)).toThrow();
    expect(() => assertAllowedWebhookUrl('https://[2002:7f00:0001::1]/hook', false)).toThrow();
    expect(() => assertAllowedWebhookUrl('https://[2001:db8::1]/hook', false)).toThrow();

    // 3. WebSocket query param spoofing stripped for admin auth
    let forwardedUrl = '';
    const mockStub = {
      fetch: vi.fn(async (req: Request) => {
        forwardedUrl = req.url;
        return new Response('ok', { status: 200 });
      }),
    };
    const wsEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () => mockStub as unknown as DurableObjectStub<RealtimeHub>,
      } as unknown as DurableObjectNamespace<RealtimeHub>,
    };
    const wsRes = await worker.fetch(
      new Request('http://localhost/api/realtime/ws?role=staff&banks=VCB', {
        headers: { Cookie: adminCookie, Upgrade: 'websocket' },
      }),
      wsEnv,
    );
    expect(wsRes.status).toBe(200);
    expect(new URL(forwardedUrl).searchParams.get('role')).toBe('admin');
    expect(new URL(forwardedUrl).searchParams.get('banks')).toBeNull();
  });
});

describe('Security Audit Regression Suite Phase 3 (2026-12-04 Post-MCP/Studio)', () => {
  let env: Env;
  let adminCookie: string;
  let mcpKey: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'AuditPhase3Pass!2026',
      SESSION_SECRET: 'AuditPhase3Session_2026',
      INGEST_SECRET: 'pp_live_audit3_ingest_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
    };
    adminCookie = await loginAndGetCookie(env);
    const setRes = await worker.fetch(
      new Request('http://localhost/api/settings', { headers: { Cookie: adminCookie } }),
      env,
    );
    mcpKey = ((await setRes.json()) as { data: { mcp_api_key: string } }).data.mcp_api_key;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: public/_headers enforces wildcard /* CSP, X-Frame-Options, and nosniff for Cloudflare Static Assets SPA routes', () => {
    const headersPath = path.resolve(__dirname, '../public/_headers');
    const content = fs.readFileSync(headersPath, 'utf8');
    expect(content).toMatch(/^\/\*/m);
    expect(content).toContain('X-Frame-Options: DENY');
    expect(content).toContain('X-Content-Type-Options: nosniff');
    expect(content).toContain("frame-ancestors 'none'");
    expect(content).toContain("script-src 'self'");
  });

  it('F-002: revokes staff WebSockets on MCP staff disablement and gates RealtimeHub broadcast by staff_viewer_enabled', async () => {
    const disconnectSpy = vi.fn(async () => 1);
    const broadcastSpy = vi.fn(async () => 0);
    const rtEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () =>
          ({
            disconnectStaffSockets: disconnectSpy,
            broadcastTransaction: broadcastSpy,
          }) as unknown as DurableObjectStub<RealtimeHub>,
      } as unknown as DurableObjectNamespace<RealtimeHub>,
    };

    // Deny: MCP configure_alerts_and_security disabling staff_viewer_enabled must revoke sockets
    const mcpRes = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'configure_alerts_and_security',
            arguments: { staff_viewer_enabled: false },
          },
        }),
      }),
      rtEnv,
    );
    expect(mcpRes.status).toBe(200);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Broadcast during transaction ingest passes staffViewerEnabled=false
    const rtBody = {
      event_id: 'rt-gate-1',
      sender: 'TPB',
      message: 'TPBank: +50.000 VND vao TK 69238686888. Noi dung: DH1001',
    };
    await ingestWebhookJson({
      db: rtEnv.DB,
      env: rtEnv,
      rawBody: JSON.stringify(rtBody),
      body: rtBody,
    });
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(broadcastSpy.mock.calls[0][2]).toBe(false);

    // Direct RealtimeHub unit check: disabled staffViewerEnabled disconnects staffSockets and sends only to admin
    const adminWs = { send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const staffWs = { send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const hub = new RealtimeHub(
      {
        blockConcurrencyWhile: (fn: () => Promise<void>) => {
          void fn();
        },
        storage: { sql: { exec: () => ({ toArray: () => [] }) } },
        getWebSockets: (tag?: string) =>
          tag === 'admin' ? [adminWs] : tag === 'staff' ? [staffWs] : [adminWs, staffWs],
        getTags: (ws: WebSocket) => (ws === adminWs ? ['admin'] : ['staff']),
      } as unknown as DurableObjectState,
      rtEnv,
    );
    await hub.broadcastTransaction(
      {
        id: 1,
        order_id: 'DH1001',
        reference_code: 'REF1',
        amount: 50000,
        bank_code: 'TPB',
        bank_name: 'TPBank',
        account_number: '69238686888',
        sender_name: 'KHACH',
        transaction_type: 'credit',
        transaction_date: new Date().toISOString(),
        description: 'DH1001',
        balance_after: 100000,
        source: 'webhook',
        webhook_status: 'success',
        raw_data: null,
        created_at: new Date().toISOString(),
      },
      ['TPB'],
      false,
    );
    expect((adminWs as unknown as { send: ReturnType<typeof vi.fn> }).send).toHaveBeenCalledTimes(1);
    expect((staffWs as unknown as { send: ReturnType<typeof vi.fn> }).send).not.toHaveBeenCalled();
    expect((staffWs as unknown as { close: ReturnType<typeof vi.fn> }).close).toHaveBeenCalled();
  });

  it('F-003: prevents TOCTOU duplicate transactions & double payment_links credit while allowing concurrent partial payments', async () => {
    await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          is_default: true,
        }),
      }),
      env,
    );

    const linkRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          title: 'Race Test Order',
          order_code: 'RACE01',
          expected_amount: 200000,
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );
    const linkSlug = ((await linkRes.json()) as { data: { slug: string } }).data.slug;

    // Concurrent duplicate delivery with same event_id + concurrent delivery with different event_id in 10m window
    const raceBody1 = {
      event_id: 'dup-race-id',
      sender: 'TPB',
      message: 'TPBank: +120.000 VND vao TK 69238686888. Noi dung: RACE01 dot 1',
    };
    const raceBody2 = {
      event_id: 'dup-race-other',
      sender: 'TPB',
      message: 'TPBank: +120.000 VND vao TK 69238686888. Noi dung: RACE01 dot 1',
    };
    const [r1, r2, r3] = await Promise.all([
      ingestWebhookJson({ db: env.DB, env, rawBody: JSON.stringify(raceBody1), body: raceBody1 }),
      ingestWebhookJson({ db: env.DB, env, rawBody: JSON.stringify(raceBody1), body: raceBody1 }),
      ingestWebhookJson({ db: env.DB, env, rawBody: JSON.stringify(raceBody2), body: raceBody2 }),
    ]);
    const processedCount = [r1, r2, r3].filter((r) => r.status === 'processed').length;
    expect(processedCount).toBe(1);

    const afterPart1 = await worker.fetch(new Request(`http://localhost/api/public/pay/${linkSlug}`), env);
    const part1Json = (await afterPart1.json()) as { data: { paid_amount: number; status: string } };
    expect(part1Json.data.paid_amount).toBe(120000);
    expect(part1Json.data.status).toBe('underpaid');

    // Legitimate second partial payment (different amount 80,000) completes atomically
    const part2Body = {
      event_id: 'legit-part-2',
      sender: 'TPB',
      message: 'TPBank: +80.000 VND vao TK 69238686888. Noi dung: RACE01 dot 2',
    };
    const r4 = await ingestWebhookJson({ db: env.DB, env, rawBody: JSON.stringify(part2Body), body: part2Body });
    expect(r4.status).toBe('processed');
    const afterPart2 = await worker.fetch(new Request(`http://localhost/api/public/pay/${linkSlug}`), env);
    const part2Json = (await afterPart2.json()) as { data: { paid_amount: number; status: string } };
    expect(part2Json.data.paid_amount).toBe(200000);
    expect(part2Json.data.status).toBe('paid');
  });

  it('F-004: redacts Gmail confirmation links/codes and non-transaction mail bodies from read-only MCP tools & resources', async () => {
    await env.DB.prepare(
      `INSERT INTO inbound_events (
        channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        'email',
        'evt-fwd-ro',
        'forward_confirmation',
        'forwarding-noreply@google.com',
        'pay@shop.example',
        'Gmail Forwarding Confirmation',
        'Confirmation code: 555666777',
        JSON.stringify({
          kind: 'email',
          from: 'forwarding-noreply@google.com',
          to: 'pay@shop.example',
          subject: 'Gmail Forwarding Confirmation',
          text: 'Sensitive confirmation token body https://mail.google.com/mail/vf-secret-token',
          confirmation_code: '555666777',
          confirmation_link: 'https://mail.google.com/mail/vf-secret-token',
          requested_by: 'owner@gmail.com',
        }),
        new Date().toISOString(),
      )
      .run();

    // Switch MCP to Read-Only mode
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ mcp_allow_write: false }),
      }),
      env,
    );

    const listRes = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_inbound_events', arguments: { status: 'forward_confirmation' } },
        }),
      }),
      env,
    );
    const listText = await listRes.text();
    expect(listText).not.toContain('vf-secret-token');
    expect(listText).not.toContain('555666777');
    expect(listText).not.toContain('Sensitive confirmation token body');

    const dashRes = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_dashboard_summary', arguments: {} },
        }),
      }),
      env,
    );
    const dashText = await dashRes.text();
    expect(dashText).not.toContain('vf-secret-token');
    expect(dashText).not.toContain('555666777');
    expect(dashText).not.toContain('payload_json');

    const resRead = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'resources/read',
          params: { uri: 'pay://dashboard/summary' },
        }),
      }),
      env,
    );
    const resText = await resRead.text();
    expect(resText).not.toContain('vf-secret-token');
    expect(resText).not.toContain('555666777');
  });

  it('F-005/F-006: enforces shop bank_accounts allowlist on /api/qr/img and MCP generate_vietqr & create_payment_link', async () => {
    // Register only TPB / 69238686888
    await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          is_default: true,
        }),
      }),
      env,
    );

    // Deny: unauthenticated /api/qr/img for unregistered account -> 403
    const unauthSvg = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=VCB&acc=999988887777&amount=100000'),
      env,
    );
    expect(unauthSvg.status).toBe(403);

    // Allow: unauthenticated /api/qr/img for registered account -> 200 public
    const okPublicSvg = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=TPB&acc=69238686888&amount=100000'),
      env,
    );
    expect(okPublicSvg.status).toBe(200);
    expect(okPublicSvg.headers.get('cache-control')).toContain('public');

    // Allow: admin /api/qr/img for preview -> 200 private
    const okAdminSvg = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=VCB&acc=999988887777&amount=100000', {
        headers: { Cookie: adminCookie },
      }),
      env,
    );
    expect(okAdminSvg.status).toBe(200);
    expect(okAdminSvg.headers.get('cache-control')).toContain('private');

    // Deny: MCP generate_vietqr and create_payment_link with unregistered external account
    const mcpGenBad = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'generate_vietqr',
            arguments: { bank_code: 'VCB', account_number: '999988887777', amount: 50000 },
          },
        }),
      }),
      env,
    );
    expect(((await mcpGenBad.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    const mcpLinkBad = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'create_payment_link',
            arguments: {
              title: 'Divert attempt',
              expected_amount: 50000,
              bank_code: 'VCB',
              account_number: '999988887777',
              account_holder: 'ATTACKER',
            },
          },
        }),
      }),
      env,
    );
    expect(((await mcpLinkBad.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    // Allow: registered account succeeds
    const mcpGenOk = await worker.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'generate_vietqr',
            arguments: { bank_code: 'TPB', account_number: '69238686888', amount: 50000 },
          },
        }),
      }),
      env,
    );
    expect(((await mcpGenOk.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();
  });

  it('F-007: sanitizeHalftonePreset handles omitted fg/bg safely, rejects malformed base64, and unpackers do not throw', () => {
    // Omitted fg/bg must not throw TypeError
    const sanitized = sanitizeHalftonePreset({
      preset_id: 'safe_1',
      bits_pack: 'b64:AA==',
    });
    expect(sanitized).not.toBeNull();
    expect(sanitized?.fg).toBe('#0f172a');
    expect(sanitized?.bg).toBe('#ffffff');

    // Malformed base64 bits_pack rejected cleanly
    expect(sanitizeHalftonePreset({ preset_id: 'bad_1', bits_pack: 'b64:!!!' })).toBeNull();

    // Unpackers never throw even if Buffer is unavailable or base64 is malformed
    expect(() => unpackDarkBits('b64:!!!', 16)).not.toThrow();
    expect(unpackDarkBits('b64:!!!', 16)).toEqual(new Array(16).fill(false));
    expect(() => unpackRgbGrid('b64:!!!', 4)).not.toThrow();
    expect(unpackRgbGrid('b64:!!!', 4)).toBeUndefined();

    // Photo preset up to grid_w = 270 preserves rgb_pack cleanly
    const maxPhoto = packRgbGrid(new Array(270 * 270).fill([10, 20, 30]));
    const sanitizedPhoto = sanitizeHalftonePreset({
      preset_id: 'photo_270',
      grid_w: 270,
      color_mode: 'photo',
      bits_pack: 'b64:AA==',
      rgb_pack: maxPhoto,
    });
    expect(sanitizedPhoto?.rgb_pack).toBe(maxPhoto);
  });
});
