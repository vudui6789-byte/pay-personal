import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function b64UrlEncode(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeFakePngDataUrl(sizeBytes = 64): string {
  const bytes = new Uint8Array(Math.max(32, sizeBytes));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  return `data:image/png;base64,${toBase64(bytes)}`;
}

async function loginAndGetCookie(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('https://pay.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

describe('Authorized Security Audit Remediations (2026-12-05)', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'audit-admin-pass-2026',
      SESSION_SECRET: 'audit-session-secret-2026',
      INGEST_SECRET: 'pp_live_audit_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Audit Shop',
    };
    sessionCookie = await loginAndGetCookie(env);

    await worker.fetch(
      new Request('https://pay.example.com/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          is_default: true,
        }),
      }),
      env,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: rejects AI receipt bare-amount fallback, old-receipt replay across orders, and prefix collisions (DH10 vs DH105)', async () => {
    // Seed 3 real D1 transactions
    const seedTxs = [
      {
        id: 'AUD_TX_1',
        gateway: 'TPBank',
        accountNumber: '69238686888',
        transferType: 'in',
        transferAmount: 29000,
        content: 'NGUYEN VAN A chuyen tien',
      },
      {
        id: 'AUD_TX_2',
        gateway: 'TPBank',
        accountNumber: '69238686888',
        referenceCode: 'FT901',
        transferType: 'in',
        transferAmount: 125000,
        content: 'DH901 thanh toan',
      },
      {
        id: 'AUD_TX_3',
        gateway: 'TPBank',
        accountNumber: '69238686888',
        transferType: 'in',
        transferAmount: 55000,
        content: 'DH105 thanh toan',
      },
    ];
    for (const payload of seedTxs) {
      await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_audit_ingest_key' },
          body: JSON.stringify(payload),
        }),
        env,
      );
    }

    const aiMock = vi.fn();
    env.AI = { run: aiMock } as unknown as Env['AI'];
    const png = makeFakePngDataUrl();

    // Case 1A: 48h bare-amount collision must NOT auto-match unrelated coffee transaction
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 29000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'KE GIAN CHUYEN KHOAN',
        reference_code: null,
        confidence: 0.92,
      }),
    });
    const r1a = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/vision/verify-receipt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ image_data_url: png }),
        }),
        env,
      )
    ).json()) as { data: { verdict: string; matched_transaction: unknown } };
    expect(r1a.data.verdict).toBe('pending_unverified');
    expect(r1a.data.matched_transaction).toBeNull();

    // Case 1B: Old receipt replay against expected_order_code DH999 or mismatched expected_amount 250000
    aiMock.mockResolvedValue({
      response: JSON.stringify({
        amount: 125000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'DH901 thanh toan',
        reference_code: 'FT901',
        confidence: 0.97,
      }),
    });
    const r1bOrder = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/vision/verify-receipt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ image_data_url: png, expected_order_code: 'DH999' }),
        }),
        env,
      )
    ).json()) as { data: { verdict: string; matched_transaction: unknown } };
    expect(r1bOrder.data.verdict).toBe('pending_unverified');
    expect(r1bOrder.data.matched_transaction).toBeNull();

    const r1bAmount = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/vision/verify-receipt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ image_data_url: png, expected_order_code: 'DH901', expected_amount: 250000 }),
        }),
        env,
      )
    ).json()) as { data: { verdict: string; matched_transaction: unknown } };
    expect(r1bAmount.data.verdict).toBe('pending_unverified');
    expect(r1bAmount.data.matched_transaction).toBeNull();

    // Case 1C: Order ID prefix collision DH10 must NOT match DH105
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 55000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'DH10 thanh toan',
        reference_code: null,
        confidence: 0.94,
      }),
    });
    const r1c = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/vision/verify-receipt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ image_data_url: png }),
        }),
        env,
      )
    ).json()) as { data: { verdict: string; matched_transaction: unknown } };
    expect(r1c.data.verdict).toBe('pending_unverified');
    expect(r1c.data.matched_transaction).toBeNull();

    // Case 1D: Legitimate DH901 + 125000 + FT901 still returns matched_ledger
    const r1d = (await (
      await worker.fetch(
        new Request('https://pay.example.com/api/vision/verify-receipt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ image_data_url: png, expected_order_code: 'DH901', expected_amount: 125000 }),
        }),
        env,
      )
    ).json()) as { data: { verdict: string; matched_transaction: { amount: number } | null } };
    expect(r1d.data.verdict).toBe('matched_ledger');
    expect(r1d.data.matched_transaction?.amount).toBe(125000);
  });

  it('F-002: enforces Web Push host allowlist, VAPID sub privacy, cross-role isolation, and per-role quota', async () => {
    const staffToken = 'stf_audit_tok_123';
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          inbound_email_address: 'secret-bank-hook-99@shop.example',
          staff_viewer_enabled: true,
          staff_viewer_token: staffToken,
          staff_allowed_banks: ['TPB'],
        }),
      }),
      env,
    );

    const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const p256dh = b64UrlEncode(new Uint8Array((await crypto.subtle.exportKey('raw', kp.publicKey)) as ArrayBuffer));
    const auth = b64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

    // Case 2A: Reject arbitrary non-Push-Service public HTTPS hosts
    for (const evil of [
      'https://evil-attacker.example/collect',
      'https://script.google.com/macros/s/evil/exec',
    ]) {
      const badStaff = await worker.fetch(
        new Request('https://pay.example.com/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Staff-Token': staffToken },
          body: JSON.stringify({ endpoint: evil, keys: { p256dh, auth } }),
        }),
        env,
      );
      expect(badStaff.status).toBe(400);

      const badAdmin = await worker.fetch(
        new Request('https://pay.example.com/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ endpoint: evil, keys: { p256dh, auth } }),
        }),
        env,
      );
      expect(badAdmin.status).toBe(400);
    }

    // Legitimate browser push hosts allowed
    const adminEndpoint = 'https://fcm.googleapis.com/fcm/send/admin-protected';
    for (const good of [
      adminEndpoint,
      'https://updates.push.services.mozilla.com/wpush/v2/ok-2',
      'https://web.push.apple.com/ok-3',
      'https://wns2-sg2p.notify.windows.com/ok-4',
    ]) {
      const okRes = await worker.fetch(
        new Request('https://pay.example.com/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ endpoint: good, keys: { p256dh, auth } }),
        }),
        env,
      );
      expect(okRes.status).toBe(200);
    }

    // Case 2C: Staff cannot overwrite/hijack Admin endpoint
    const stealRes = await worker.fetch(
      new Request('https://pay.example.com/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Staff-Token': staffToken },
        body: JSON.stringify({ endpoint: adminEndpoint, keys: { p256dh, auth } }),
      }),
      env,
    );
    expect([400, 409]).toContain(stealRes.status);
    const adminRow = await env.DB
      .prepare('SELECT role FROM push_subscriptions WHERE endpoint = ?')
      .bind(adminEndpoint)
      .first<{ role: string }>();
    expect(adminRow?.role).toBe('admin');

    // Case 2D: Registering 12 Staff endpoints caps staff rows <= 10 and preserves Admin row
    for (let i = 1; i <= 12; i += 1) {
      const staffSubRes = await worker.fetch(
        new Request('https://pay.example.com/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Staff-Token': staffToken },
          body: JSON.stringify({
            endpoint: `https://updates.push.services.mozilla.com/wpush/v2/staff-cap-${i}`,
            keys: { p256dh, auth },
          }),
        }),
        env,
      );
      expect(staffSubRes.status).toBe(200);
    }
    const staffCount = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM push_subscriptions WHERE role = 'staff'")
      .first<{ cnt: number }>();
    expect(staffCount?.cnt).toBeLessThanOrEqual(10);

    // Case 2B: Outbound VAPID JWT sub must NOT leak private inbound_email_address; Admin endpoint still receives push
    const dispatchedUrls: Array<{ url: string; authHeader: string }> = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl.startsWith('https://fcm.googleapis.com/') || targetUrl.startsWith('https://updates.push.services.mozilla.com/') || targetUrl.startsWith('https://web.push.apple.com/') || targetUrl.startsWith('https://wns2-')) {
        dispatchedUrls.push({ url: targetUrl, authHeader: new Headers(init?.headers).get('authorization') || '' });
        return new Response(null, { status: 201 });
      }
      return origFetch(input, init);
    });

    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_audit_ingest_key' },
        body: JSON.stringify({
          id: 'PUSH_CAP_PRIV_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 50000,
          content: 'DH777',
        }),
      }),
      env,
    );

    const adminDispatch = dispatchedUrls.find((d) => d.url === adminEndpoint);
    expect(adminDispatch).toBeDefined();
    const jwtMatch = adminDispatch!.authHeader.match(/^vapid t=([^,]+),/);
    expect(jwtMatch).toBeTruthy();
    const jwtPayloadPart = jwtMatch![1].split('.')[1];
    const pad = '='.repeat((4 - (jwtPayloadPart.length % 4)) % 4);
    const decodedSubJson = atob((jwtPayloadPart + pad).replace(/-/g, '+').replace(/_/g, '/'));
    expect(decodedSubJson).not.toContain('secret-bank-hook-99');
    expect(decodedSubJson).not.toContain('shop.example');
  });

  it('F-003: actively enforces sliding-window rate limits on /api/staff/verify-receipt', async () => {
    const staffToken = 'stf_rate_limit_tok';
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ staff_viewer_enabled: true, staff_viewer_token: staffToken }),
      }),
      env,
    );

    const aiMock = vi.fn().mockResolvedValue({
      response: JSON.stringify({
        amount: 50000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'TEST',
        confidence: 0.9,
      }),
    });
    env.AI = { run: aiMock } as unknown as Env['AI'];
    const png = makeFakePngDataUrl();

    for (let i = 1; i <= 12; i += 1) {
      const res = await worker.fetch(
        new Request('https://pay.example.com/api/staff/verify-receipt', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Staff-Token': staffToken,
            'CF-Connecting-IP': '203.0.113.77',
          },
          body: JSON.stringify({ image_data_url: png }),
        }),
        env,
      );
      expect(res.status).toBe(200);
    }

    const res13 = await worker.fetch(
      new Request('https://pay.example.com/api/staff/verify-receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Staff-Token': staffToken,
          'CF-Connecting-IP': '203.0.113.77',
        },
        body: JSON.stringify({ image_data_url: png }),
      }),
      env,
    );
    expect(res13.status).toBe(429);
    expect(Number(res13.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(aiMock).toHaveBeenCalledTimes(12);
  });

  it('F-004: checks auth before body parse on GPT Actions and allows >256KB PNG only for verify_transfer_receipt', async () => {
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_audit_ingest_key' },
        body: JSON.stringify({
          id: 'MCP_IMG_REAL_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          referenceCode: 'FT888',
          transferType: 'in',
          transferAmount: 90000,
          content: 'DH888 thanh toan',
        }),
      }),
      env,
    );

    const settingsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const mcpKey = ((await settingsRes.json()) as { data: { mcp_api_key: string } }).data.mcp_api_key;

    // 1. Unauthenticated /api/gpt/actions/* with invalid JSON must return 401 (auth BEFORE JSON parse)
    const unauthGpt = await worker.fetch(
      new Request('https://pay.example.com/api/gpt/actions/get_profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid json!!!',
      }),
      env,
    );
    expect(unauthGpt.status).toBe(401);
    expect(unauthGpt.headers.get('www-authenticate')).toContain('Bearer');

    // 2. 350 KB PNG (~466 KB base64 JSON > 256 KB) succeeds on verify_transfer_receipt (both /mcp and /api/gpt/actions/*)
    const bigPng = makeFakePngDataUrl(350_000);
    env.AI = {
      run: vi.fn().mockResolvedValue({
        response: JSON.stringify({
          amount: 90000,
          bank_code: 'TPB',
          recipient_account: '69238686888',
          transfer_content: 'DH888 thanh toan',
          reference_code: 'FT888',
          confidence: 0.96,
        }),
      }),
    } as unknown as Env['AI'];

    const mcpBigRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'verify_transfer_receipt', arguments: { image_data_url: bigPng, expected_order_code: 'DH888' } },
        }),
      }),
      env,
    );
    expect(mcpBigRes.status).toBe(200);
    const mcpBigJson = (await mcpBigRes.json()) as { result: { structuredContent?: { verdict: string } } };
    expect(mcpBigJson.result.structuredContent?.verdict).toBe('matched_ledger');

    const gptBigRes = await worker.fetch(
      new Request('https://pay.example.com/api/gpt/actions/verify_transfer_receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({ image_data_url: bigPng, expected_order_code: 'DH888' }),
      }),
      env,
    );
    expect(gptBigRes.status).toBe(200);

    // 3. Large >256KB body on non-vision tool MUST still be rejected with 413
    const padStr = 'A'.repeat(350_000);
    const mcpOtherTooBig = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_profile', arguments: { filler: padStr } },
        }),
      }),
      env,
    );
    expect(mcpOtherTooBig.status).toBe(413);

    const gptOtherTooBig = await worker.fetch(
      new Request('https://pay.example.com/api/gpt/actions/get_profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpKey}` },
        body: JSON.stringify({ filler: padStr }),
      }),
      env,
    );
    expect(gptOtherTooBig.status).toBe(413);
  });

  it('F-005: blocks protocol-relative //evil.example redirect in public/sw.js push/notificationclick handlers', async () => {
    const swCode = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');
    const listeners: Record<string, (ev: unknown) => void> = {};
    const shownNotifications: Array<{ title: string; options: { data?: { url?: string } } }> = [];
    const openedUrls: string[] = [];

    const mockSelf = {
      location: new URL('https://pay.example.com/sw.js'),
      skipWaiting: vi.fn(),
      addEventListener: (type: string, cb: (ev: unknown) => void) => {
        listeners[type] = cb;
      },
      clients: {
        claim: vi.fn().mockResolvedValue(undefined),
        matchAll: vi.fn().mockResolvedValue([]),
        openWindow: vi.fn((u: string) => {
          openedUrls.push(u);
          return Promise.resolve(null);
        }),
      },
      registration: {
        showNotification: vi.fn((title: string, options: { data?: { url?: string } }) => {
          shownNotifications.push({ title, options });
          return Promise.resolve();
        }),
      },
    };

    const runSw = new Function('self', swCode);
    runSw(mockSelf);
    expect(typeof listeners.push).toBe('function');
    expect(typeof listeners.notificationclick).toBe('function');

    const dispatchPushAndClick = async (rawUrl: string) => {
      const waitPromises: Promise<unknown>[] = [];
      listeners.push({
        data: { json: () => ({ title: 'Test', body: 'Body', url: rawUrl }) },
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);
      const latest = shownNotifications[shownNotifications.length - 1];
      const clickPromises: Promise<unknown>[] = [];
      listeners.notificationclick({
        notification: { close: vi.fn(), data: latest.options.data },
        waitUntil: (p: Promise<unknown>) => clickPromises.push(p),
      });
      await Promise.all(clickPromises);
      return {
        notifiedUrl: latest.options.data?.url,
        openedUrl: openedUrls[openedUrls.length - 1],
      };
    };

    const protoRel = await dispatchPushAndClick('//evil.example/phish');
    expect(protoRel.notifiedUrl).toBe('/#transactions');
    expect(protoRel.openedUrl).toBe('/#transactions');

    const crossOrigin = await dispatchPushAndClick('https://evil.example/phish');
    expect(crossOrigin.notifiedUrl).toBe('/#transactions');
    expect(crossOrigin.openedUrl).toBe('/#transactions');

    const validPath = await dispatchPushAndClick('/staff/tok_1');
    expect(validPath.notifiedUrl).toBe('/staff/tok_1');
    expect(validPath.openedUrl).toBe('/staff/tok_1');
  });
});
