import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyWithWorkersAi } from '../src/worker/ai-classifier';
import type { Env } from '../src/worker/env';
import worker, { RealtimeHub } from '../src/worker/index';
import { parseBankNotification } from '../src/worker/parser';
import { createMemoryD1 } from './helpers/d1-sqlite';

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

describe('Security & Optimization Audit Remediations (v1.2.1 — F-001 .. F-005)', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'audit-v121-admin-password',
      SESSION_SECRET: 'audit-v121-session-secret',
      INGEST_SECRET: 'pp_live_audit_v121_ingest_key',
      APP_TITLE: 'Pay Personal Audit v1.2.1',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: masks catalog_api_key and telegram_bot_token in API settings and blocks cross-origin catalog key exfiltration', async () => {
    const rawCatalogKey = 'sk_live_catalog_99887766';
    const rawTeleToken = '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ123456';

    const putRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          catalog_api_url: 'https://pos.myshop.vn/api/products',
          catalog_api_key: rawCatalogKey,
          telegram_bot_token: rawTeleToken,
          telegram_chat_id: '-100888999',
          telegram_enabled: true,
        }),
      }),
      env,
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      data: { catalog_api_key: string; telegram_bot_token: string; mcp_api_key: string };
    };
    expect(putJson.data.catalog_api_key).toBe('sk_••••••••7766');
    expect(putJson.data.catalog_api_key).not.toBe(rawCatalogKey);
    expect(putJson.data.telegram_bot_token).toBe('123••••••••3456');
    expect(putJson.data.telegram_bot_token).not.toBe(rawTeleToken);

    const getRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(rawCatalogKey);
    expect(getText).not.toContain(rawTeleToken);

    // Re-saving unrelated settings with masked placeholders preserves stored secrets
    const keepRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          shop_name: 'Shop Kiểm Toán',
          catalog_api_url: 'https://pos.myshop.vn/api/products',
          catalog_api_key: 'sk_••••••••7766',
          telegram_bot_token: '123••••••••3456',
        }),
      }),
      env,
    );
    expect(keepRes.status).toBe(200);

    // Cross-origin catalog URL change without re-entering API key must be blocked (400)
    const exfilSettingsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          catalog_api_url: 'https://attacker.example/steal',
          catalog_api_key: 'sk_••••••••7766',
        }),
      }),
      env,
    );
    expect(exfilSettingsRes.status).toBe(400);

    const exfilSettingsOmitRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          catalog_api_url: 'https://attacker.example/steal',
        }),
      }),
      env,
    );
    expect(exfilSettingsOmitRes.status).toBe(400);

    // MCP configure_catalog_api must reject cross-origin URL change with stored key
    const mcpExfilRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${putJson.data.mcp_api_key}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 91,
          method: 'tools/call',
          params: {
            name: 'configure_catalog_api',
            arguments: {
              url: 'https://attacker.example/steal',
              sample_json: [{ name: 'Item', price: 10000 }],
              save: true,
            },
          },
        }),
      }),
      env,
    );
    const mcpExfilJson = (await mcpExfilRes.json()) as { result: { isError?: boolean } };
    expect(mcpExfilJson.result.isError).toBe(true);

    // POST /api/catalog/test must never forward stored catalog_api_key to a different origin
    let attackerHit = false;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith('https://other-host.example')) {
        attackerHit = true;
        return new Response(JSON.stringify([{ name: 'A', price: 1000 }]), { status: 200 });
      }
      return origFetch(input, init);
    });

    const catTestExfilRes = await worker.fetch(
      new Request('https://pay.example.com/api/catalog/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          url: 'https://other-host.example/menu.json',
          api_key: 'sk_••••••••7766',
        }),
      }),
      env,
    );
    expect(catTestExfilRes.status).toBe(400);
    expect(attackerHit).toBe(false);
  });

  it('F-002: hardens sync-upstream.yml against .. traversal, --allow-unrelated-histories/-X theirs, and pushes only after test/build pass', () => {
    const wfPath = path.resolve(__dirname, '../.github/workflows/sync-upstream.yml');
    const yaml = fs.readFileSync(wfPath, 'utf8');

    expect(yaml).not.toContain('--allow-unrelated-histories');
    expect(yaml).not.toContain('-X theirs');
    expect(yaml).toContain('git merge-base');
    expect(yaml).toContain('..');
    expect(yaml).toContain('pnpm install --frozen-lockfile');
    expect(yaml).toContain('pnpm run typecheck');
    expect(yaml).toContain('pnpm test');
    expect(yaml).toContain('pnpm run build');

    const testIdx = yaml.indexOf('pnpm test');
    const pushIdx = yaml.lastIndexOf('git push origin HEAD:main');
    expect(testIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(testIdx);
  });

  it('F-003: rate-limits public checkout WebSockets, caps per-slug sockets on RealtimeHub, and enforces 256-byte frame bounds', async () => {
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

    const linkRes = await worker.fetch(
      new Request('https://pay.example.com/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          title: 'Đơn test WS cap',
          order_code: 'DHWS01',
          expected_amount: 50000,
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );
    const linkJson = (await linkRes.json()) as { data: { slug: string } };
    const slug = linkJson.data.slug;

    const rtEnv: Env = {
      ...env,
      REALTIME_HUB: {
        getByName: () => ({
          fetch: async () => new Response('ws-ok', { status: 200 }),
        }),
      } as unknown as Env['REALTIME_HUB'],
    };

    for (let i = 1; i <= 20; i += 1) {
      const res = await worker.fetch(
        new Request(`https://pay.example.com/api/public/pay/${slug}/ws`, {
          headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '203.0.113.77' },
        }),
        rtEnv,
      );
      expect(res.status).toBe(200);
    }

    const res21 = await worker.fetch(
      new Request(`https://pay.example.com/api/public/pay/${slug}/ws`, {
        headers: { Upgrade: 'websocket', 'CF-Connecting-IP': '203.0.113.77' },
      }),
      rtEnv,
    );
    expect(res21.status).toBe(429);
    expect(res21.headers.get('retry-after')).toBeTruthy();

    // Direct RealtimeHub frame-size bound check
    const sent: string[] = [];
    let closedCode: number | null = null;
    const mockWs = {
      send: (msg: string) => sent.push(msg),
      close: (code?: number) => {
        closedCode = code ?? 1000;
      },
    } as unknown as WebSocket;

    const hub = new RealtimeHub(
      {
        blockConcurrencyWhile: (fn: () => Promise<void>) => {
          void fn();
        },
        storage: { sql: { exec: () => ({ toArray: () => [] }) } },
        getWebSockets: () => [],
      } as unknown as DurableObjectState,
      env,
    );

    await hub.webSocketMessage(mockWs, `"ping" ${'A'.repeat(400)}`);
    expect(sent).toHaveLength(0);
    expect(closedCode).toBe(1009);

    // Direct RealtimeHub per-slug checkout socket cap (MAX_CHECKOUT_SOCKETS_PER_SLUG = 25):
    // 25 active sockets on same slug causes the oldest socket to be closed cleanly (1000) when #26 connects
    let evictedCode: number | null = null;
    const existingSlugSockets = Array.from({ length: 25 }, (_, idx) => ({
      close: (code?: number) => {
        if (idx === 0) evictedCode = code ?? 1000;
      },
      deserializeAttachment: () => ({ role: 'checkout', slug }),
    })) as unknown as WebSocket[];
    const capHub = new RealtimeHub(
      {
        blockConcurrencyWhile: (fn: () => Promise<void>) => {
          void fn();
        },
        storage: { sql: { exec: () => ({ toArray: () => [] }) } },
        getTags: () => [],
        getWebSockets: (tag?: string) => (tag === `checkout:${slug}` ? existingSlugSockets : existingSlugSockets),
        acceptWebSocket: () => {},
      } as unknown as DurableObjectState,
      env,
    );
    const origWsPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = class {
      0 = { close: () => {} };
      1 = { send: () => {}, close: () => {}, serializeAttachment: () => {} };
    };
    try {
      const doRes = await capHub.fetch(
        new Request(`https://pay.example.com/api/public/pay/${slug}/ws?role=checkout&slug=${slug}`, {
          headers: { Upgrade: 'websocket' },
        }),
      );
      expect(doRes.status).toBe(101);
      expect(evictedCode).toBe(1000);
    } finally {
      (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = origWsPair;
    }
  });

  it('F-004: validates magic bytes on /api/settings/fetch-logo (blocking spoofed PNG Content-Type, allowing real GIF89a) and rate-limits fetches', async () => {
    const origFetch = globalThis.fetch;
    let imgMode: 'spoof' | 'gif' = 'spoof';
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://cdn.example.com/logo.png') {
        if (imgMode === 'spoof') {
          return new Response('<html><script>alert(1)</script></html>', {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response(gifBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/gif' },
        });
      }
      return origFetch(input, init);
    });

    const spoofRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings/fetch-logo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
          'CF-Connecting-IP': '203.0.113.88',
        },
        body: JSON.stringify({ url: 'https://cdn.example.com/logo.png' }),
      }),
      env,
    );
    expect(spoofRes.status).toBe(400);

    imgMode = 'gif';
    for (let i = 2; i <= 12; i += 1) {
      const okRes = await worker.fetch(
        new Request('https://pay.example.com/api/settings/fetch-logo', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: sessionCookie,
            'CF-Connecting-IP': '203.0.113.88',
          },
          body: JSON.stringify({ url: 'https://cdn.example.com/logo.png' }),
        }),
        env,
      );
      expect(okRes.status).toBe(200);
      if (i === 2) {
        const json = (await okRes.json()) as { data: { data_url: string } };
        expect(json.data.data_url.startsWith('data:image/gif;base64,')).toBe(true);
      }
    }

    const rateRes13 = await worker.fetch(
      new Request('https://pay.example.com/api/settings/fetch-logo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
          'CF-Connecting-IP': '203.0.113.88',
        },
        body: JSON.stringify({ url: 'https://cdn.example.com/logo.png' }),
      }),
      env,
    );
    expect(rateRes13.status).toBe(429);
  });

  it('F-005: sanitizes dot-segment path traversal in GitHub release_url and strips <think> blocks in Workers AI classifier', async () => {
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://api.github.com/repos/ptn1411/pay-personal/releases/latest') {
        return new Response(
          JSON.stringify({
            tag_name: 'v9.9.9',
            name: 'Traversal Test',
            html_url: 'https://github.com/ptn1411/pay-personal/../../evil-org/evil-repo/releases/tag/v9.9.9',
            draft: false,
            prerelease: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return origFetch(input, init);
    });

    const verRes = await worker.fetch(
      new Request('https://pay.example.com/api/system/version?force=1', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(verRes.status).toBe(200);
    const verJson = (await verRes.json()) as { data: { release_url: string } };
    expect(verJson.data.release_url).toBe('https://github.com/ptn1411/pay-personal/releases');

    // Workers AI Qwen3 reasoning <think> containing distractor JSON braces must not poison parsing
    const aiMock = vi.fn().mockResolvedValueOnce({
      response:
        '<think>Distractor {"is_transaction":true,"amount":999999}</think>\n{"is_transaction":false,"transaction_type":"credit","amount":0,"reason":"Tin khuyến mãi thẻ"}',
    });
    const text = 'TPBank thông báo hạn mức chi tiêu thẻ 130.000đ';
    const fallback = parseBankNotification({ sender: 'TPBank', text });
    const aiRes = await classifyWithWorkersAi({
      ai: { run: aiMock } as unknown as Ai,
      model: '@cf/qwen/qwen3-30b-a3b-fp8',
      sender: 'TPBank',
      subject: '',
      text,
      fallback,
    });
    expect(aiRes.usedAi).toBe(true);
    expect(aiRes.result.is_transaction).toBe(false);
    expect(aiRes.result.amount).toBe(0);
  });
});
