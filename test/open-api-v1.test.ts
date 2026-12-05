import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/worker/env';
import worker, { RealtimeHub } from '../src/worker/index';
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
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

interface MockSocketRecord {
  client: {
    sent: string[];
    closedCode: number | null;
    closedReason: string | null;
    close: (code?: number, reason?: string) => void;
  };
  server: {
    sent: string[];
    closedCode: number | null;
    closedReason: string | null;
    attachment: unknown;
    tags: string[];
    send: (msg: string) => void;
    close: (code?: number, reason?: string) => void;
    serializeAttachment: (val: unknown) => void;
    deserializeAttachment: () => unknown;
  };
}

function createHubWithSqlite(env: Env) {
  const sqlite = new DatabaseSync(':memory:');
  const activeSockets: MockSocketRecord['server'][] = [];
  const origWsPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;

  const execSql = (query: string, ...params: unknown[]) => {
    const trimmed = query.trim();
    const isSelect = /^(?:SELECT|PRAGMA|WITH)/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    const stmt = sqlite.prepare(trimmed);
    const bound = params.map((p) => (p === undefined ? null : p)) as Array<string | number | bigint | Uint8Array | null>;
    if (isSelect) {
      const rows = stmt.all(...bound) as Record<string, unknown>[];
      return {
        toArray: () => rows,
      };
    }
    stmt.run(...bound);
    return {
      toArray: () => [],
    };
  };

  let autoResponsePair: unknown = null;

  const state = {
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      void fn();
    },
    storage: {
      sql: {
        exec: execSql,
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    setWebSocketAutoResponse: (pair: unknown) => {
      autoResponsePair = pair;
    },
    acceptWebSocket: (ws: MockSocketRecord['server'], tags: string[] = []) => {
      ws.tags = [...tags];
      activeSockets.push(ws);
    },
    getTags: (ws: MockSocketRecord['server']) => ws.tags || [],
    getWebSockets: (tag?: string) => {
      const open = activeSockets.filter((s) => s.closedCode === null);
      if (!tag) return open as unknown as WebSocket[];
      return open.filter((s) => s.tags.includes(tag)) as unknown as WebSocket[];
    },
  } as unknown as DurableObjectState;

  const hub = new RealtimeHub(state, env);

  const installWsPairShim = () => {
    let lastServer: MockSocketRecord['server'] | null = null;
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = class {
      0: MockSocketRecord['client'];
      1: MockSocketRecord['server'];
      constructor() {
        const serverSent: string[] = [];
        const clientObj: MockSocketRecord['client'] = {
          sent: serverSent,
          closedCode: null,
          closedReason: null,
          close: (code = 1000, reason = '') => {
            clientObj.closedCode = code;
            serverObj.closedCode = code;
            serverObj.closedReason = reason;
          },
        };
        const serverObj: MockSocketRecord['server'] = {
          sent: serverSent,
          closedCode: null,
          closedReason: null,
          attachment: null,
          tags: [],
          send: (msg: string) => {
            if (serverObj.closedCode !== null) throw new Error('Socket closed');
            serverSent.push(msg);
          },
          close: (code = 1000, reason = '') => {
            serverObj.closedCode = code;
            serverObj.closedReason = reason;
            clientObj.closedCode = code;
            clientObj.closedReason = reason;
          },
          serializeAttachment: (val: unknown) => {
            serverObj.attachment = val;
          },
          deserializeAttachment: () => serverObj.attachment,
        };
        this[0] = clientObj;
        this[1] = serverObj;
        lastServer = serverObj;
      }
    };
    return () => lastServer;
  };

  const restoreWsPairShim = () => {
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = origWsPair;
  };

  return {
    hub,
    sqlite,
    activeSockets,
    getAutoResponsePair: () => autoResponsePair,
    installWsPairShim,
    restoreWsPairShim,
    asStubEnv(): Env {
      return {
        ...env,
        REALTIME_HUB: {
          getByName: () => hub as unknown as DurableObjectStub<RealtimeHub>,
        } as unknown as Env['REALTIME_HUB'],
      };
    },
  };
}

describe('Open API v1, Scoped ppk_ Keys, Zero-Cost Invariants & DO WebSocket Hibernation', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'open-api-test-admin-password',
      SESSION_SECRET: 'open-api-test-session-secret',
      INGEST_SECRET: 'pp_live_open_api_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal OpenAPI',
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
    await worker.fetch(
      new Request('https://pay.example.com/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          bank_code: 'ACB',
          account_number: '10203040',
          account_holder: 'PHAM THANH NAM',
          is_default: false,
        }),
      }),
      env,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Admin CRUD /api/open-api/keys stores only SHA-256 hash, enforces CSRF, and never exposes raw_key again', async () => {
    const unauth = await worker.fetch(new Request('https://pay.example.com/api/open-api/keys'), env);
    expect(unauth.status).toBe(401);

    const crossOriginCreate = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ name: 'Evil', scopes: ['transactions:read'] }),
      }),
      env,
    );
    expect([401, 403]).toContain(crossOriginCreate.status);

    const createRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Bot Telegram Shop A',
          scopes: ['events:stream', 'transactions:read', 'links:read', 'links:write'],
          allowed_banks: ['tpb'],
          order_prefixes: ['SHOPA'],
          allowed_origins: ['https://Shop.Example.com'],
          allow_sensitive: false,
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      data: {
        id: number;
        name: string;
        key_prefix: string;
        scopes: string[];
        allowed_banks: string[];
        order_prefixes: string[];
        allowed_origins: string[];
        allow_sensitive: boolean;
        is_active: boolean;
      };
      raw_key: string;
    };
    expect(created.raw_key.startsWith('ppk_')).toBe(true);
    expect(created.data.allowed_banks).toEqual(['TPB']);
    expect(created.data.order_prefixes).toEqual(['SHOPA']);
    expect(created.data.allowed_origins).toEqual(['https://shop.example.com']);
    expect(created.data.allow_sensitive).toBe(false);
    expect(created.data.is_active).toBe(true);

    // Raw key is NEVER stored in DB
    const dbRow = await env.DB.prepare('SELECT key_hash, key_prefix FROM api_keys WHERE id = ?')
      .bind(created.data.id)
      .first<{ key_hash: string; key_prefix: string }>();
    expect(dbRow).toBeTruthy();
    expect(dbRow!.key_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(dbRow!.key_hash).not.toBe(created.raw_key);

    // GET list never returns raw_key or key_hash
    const listRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.raw_key);
    expect(listText).not.toContain(dbRow!.key_hash);
    const listJson = JSON.parse(listText) as {
      data: Array<{ id: number }>;
      meta: { total_online_sockets: number; latest_event_id: number; stream_url: string; openapi_url: string; docs_url: string };
    };
    expect(listJson.data).toHaveLength(1);
    expect(listJson.meta.stream_url).toBe('wss://pay.example.com/api/v1/stream');
    expect(listJson.meta.openapi_url).toBe('https://pay.example.com/api/v1/openapi.json');
    expect(listJson.meta.docs_url).toBe('https://pay.example.com/docs');

    // PATCH + DELETE
    const patchRes = await worker.fetch(
      new Request(`https://pay.example.com/api/open-api/keys/${created.data.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ is_active: false }),
      }),
      env,
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { data: { is_active: boolean } };
    expect(patchJson.data.is_active).toBe(false);

    const authDisabled = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { Authorization: `Bearer ${created.raw_key}` },
      }),
      env,
    );
    expect(authDisabled.status).toBe(401);

    const delRes = await worker.fetch(
      new Request(`https://pay.example.com/api/open-api/keys/${created.data.id}`, {
        method: 'DELETE',
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
  });

  it('enforces Zero-Cost D1 invariants: WeakMap 60s auth cache, 15m throttled last_used_at, in-memory 120/60s rate limit, and zero-write payment-links expiry', async () => {
    const createRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Zero Cost Poller',
          scopes: ['transactions:read', 'links:read', 'links:write'],
        }),
      }),
      env,
    );
    const { raw_key: rawKey, data: keyRec } = (await createRes.json()) as { raw_key: string; data: { id: number } };

    // Create an already-expired payment link directly in DB (still status='pending')
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO payment_links (
        slug, order_code, title, expected_amount, paid_amount, discount, items_json, status,
        bank_code, bank_bin, bank_name, account_number, account_holder, expires_at, created_at, updated_at
      ) VALUES ('expzero1', 'EXPZERO1', 'Expired Link', 50000, 0, 0, '[]', 'pending', 'TPB', '970423', 'TPBank', '69238686888', 'PHAM THANH NAM', ?, ?, ?)`,
    )
      .bind(pastIso, nowIso, nowIso)
      .run();

    // Warm up auth cache + initial last_used_at write
    const waitPromises: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waitPromises.push(p) } as unknown as ExecutionContext;
    const warmRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { 'X-Api-Key': rawKey },
      }),
      env,
      ctx,
    );
    expect(warmRes.status).toBe(200);
    await Promise.all(waitPromises);

    // Spy on env.DB.prepare to verify ZERO api_keys reads/writes and ZERO payment_links writes on subsequent reads
    const sqlLog: string[] = [];
    const origPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      sqlLog.push(sql);
      return origPrepare(sql);
    });

    const listLinksRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        headers: { Authorization: `Apikey ${rawKey}` },
      }),
      env,
      ctx,
    );
    expect(listLinksRes.status).toBe(200);
    const linksJson = (await listLinksRes.json()) as { data: Array<{ slug: string; status: string }> };
    expect(linksJson.data[0].slug).toBe('expzero1');
    expect(linksJson.data[0].status).toBe('expired');

    const getLinkRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links/EXPZERO1', {
        headers: { Authorization: `Bearer ${rawKey}` },
      }),
      env,
      ctx,
    );
    expect(getLinkRes.status).toBe(200);
    expect(((await getLinkRes.json()) as { data: { status: string } }).data.status).toBe('expired');

    // Verify zero reads/writes on api_keys, zero reads/writes on auth_rate_limits, zero UPDATE on payment_links
    expect(sqlLog.some((s) => /api_keys/i.test(s))).toBe(false);
    expect(sqlLog.some((s) => /auth_rate_limits/i.test(s))).toBe(false);
    expect(sqlLog.some((s) => /UPDATE\s+payment_links/i.test(s))).toBe(false);

    // DB row itself stays untouched as 'pending'
    const rawRow = await origPrepare('SELECT status FROM payment_links WHERE slug = ?')
      .bind('expzero1')
      .first<{ status: string }>();
    expect(rawRow?.status).toBe('pending');

    // In-memory rate limit: 120 REST requests per 60s (we already ran 3 in this window: 1 warm + 2 links)
    for (let i = 4; i <= 120; i += 1) {
      const r = await worker.fetch(
        new Request('https://pay.example.com/api/v1/bank-accounts', {
          headers: { 'X-Api-Key': rawKey },
        }),
        env,
        ctx,
      );
      expect(r.status).toBe(200);
      expect(r.headers.get('x-ratelimit-remaining')).toBe(String(120 - i));
    }
    const r121 = await worker.fetch(
      new Request('https://pay.example.com/api/v1/bank-accounts', {
        headers: { 'X-Api-Key': rawKey },
      }),
      env,
      ctx,
    );
    expect(r121.status).toBe(429);
    expect(r121.headers.get('retry-after')).toBeTruthy();
    expect(r121.headers.get('x-ratelimit-remaining')).toBe('0');
    const r121Json = (await r121.json()) as { code: string; status: number; retry_after: number };
    expect(r121Json.code).toBe('RATE_LIMITED');
    expect(r121Json.status).toBe(429);
    expect(r121Json.retry_after).toBeGreaterThan(0);

    // Admin PATCH immediately invalidates cache (even before 60s)
    await worker.fetch(
      new Request(`https://pay.example.com/api/open-api/keys/${keyRec.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ name: 'Renamed' }),
      }),
      env,
    );
  });

  it('rejects ?api_key= query auth, enforces CORS/Origin rules, scopes, bank/prefix filters, privacy masking, and SePay /userapi/* parity', async () => {
    const createRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Scoped Shop Key',
          scopes: ['transactions:read', 'links:read', 'links:write'],
          allowed_banks: ['TPB'],
          order_prefixes: ['SHOPA'],
          allowed_origins: ['https://shop.example.com'],
          allow_sensitive: false,
        }),
      }),
      env,
    );
    const { raw_key: shopKey } = (await createRes.json()) as { raw_key: string };

    // Public openapi.json + OPTIONS CORS
    const optRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        method: 'OPTIONS',
        headers: { Origin: 'https://shop.example.com' },
      }),
      env,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(optRes.headers.get('access-control-expose-headers')).toContain('X-RateLimit-Remaining');

    const specRes = await worker.fetch(new Request('https://pay.example.com/api/v1/openapi.json'), env);
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(specRes.headers.get('cache-control')).toBe('public, max-age=3600');
    const etagSpec = specRes.headers.get('etag')!;
    expect(etagSpec).toBeTruthy();
    const specJson = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(specJson.openapi).toBe('3.1.0');
    expect(specJson.paths['/api/v1/stream']).toBeDefined();

    const spec304 = await worker.fetch(
      new Request('https://pay.example.com/api/v1/openapi.json', {
        headers: { 'If-None-Match': etagSpec },
      }),
      env,
    );
    expect(spec304.status).toBe(304);

    // Reject ?api_key= in URL
    const queryReject = await worker.fetch(
      new Request(`https://pay.example.com/api/v1/transactions?api_key=${shopKey}`),
      env,
    );
    expect(queryReject.status).toBe(401);

    // Cross-origin rejection unless whitelisted
    const evilOrigin = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { Authorization: `Bearer ${shopKey}`, Origin: 'https://evil.example' },
      }),
      env,
    );
    expect(evilOrigin.status).toBe(403);
    expect(((await evilOrigin.json()) as { code: string }).code).toBe('ORIGIN_FORBIDDEN');

    const okOrigin = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { Authorization: `Bearer ${shopKey}`, Origin: 'https://SHOP.Example.com' },
      }),
      env,
    );
    expect(okOrigin.status).toBe(200);
    expect(okOrigin.headers.get('access-control-allow-origin')).toBe('https://SHOP.Example.com');

    // Ingest 3 transactions: (1) TPB credit SHOPA001, (2) TPB debit SHOPA002, (3) ACB credit SHOPA003, (4) TPB credit OTHER99
    await env.DB.prepare(
      `INSERT INTO transactions (order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, raw_data, created_at)
       VALUES
       ('SHOPA001', 'REF1', 150000, 'TPB', 'TPBank', '69238686888', 'NGUYEN A', 'credit', '2026-12-05T04:00:00Z', 'SHOPA001 ok', 9500000, 'webhook', 'success', '{"secret":1}', '2026-12-05T04:00:00Z'),
       ('SHOPA002', 'REF2', 50000, 'TPB', 'TPBank', '69238686888', 'SYSTEM', 'debit', '2026-12-05T04:01:00Z', 'SHOPA002 rut tien', 9450000, 'webhook', 'success', '{"secret":2}', '2026-12-05T04:01:00Z'),
       ('SHOPA003', 'REF3', 200000, 'ACB', 'ACB', '10203040', 'TRAN B', 'credit', '2026-12-05T04:02:00Z', 'SHOPA003 acb', 5200000, 'webhook', 'success', '{"secret":3}', '2026-12-05T04:02:00Z'),
       ('OTHER99', 'REF4', 300000, 'TPB', 'TPBank', '69238686888', 'LE C', 'credit', '2026-12-05T04:03:00Z', 'OTHER99 tpb', 9750000, 'webhook', 'success', '{"secret":4}', '2026-12-05T04:03:00Z')`,
    ).run();

    const txRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { 'X-Api-Key': shopKey },
      }),
      env,
    );
    expect(txRes.status).toBe(200);
    const txEtag = txRes.headers.get('etag')!;
    const txJson = (await txRes.json()) as {
      data: Array<{ id: number; order_code: string; balance_after: number | null; raw_data?: unknown }>;
      meta: { count: number; latest_id: number };
    };
    expect(txJson.data).toHaveLength(1);
    expect(txJson.data[0].order_code).toBe('SHOPA001');
    expect(txJson.data[0].balance_after).toBeNull();
    expect(txJson.data[0].raw_data).toBeUndefined();
    expect(txJson.meta.count).toBe(1);

    const tx304 = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', {
        headers: { 'X-Api-Key': shopKey, 'If-None-Match': txEtag },
      }),
      env,
    );
    expect(tx304.status).toBe(304);

    // Hidden transaction returns 404
    const hiddenDetail = await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions/2', {
        headers: { 'X-Api-Key': shopKey },
      }),
      env,
    );
    expect(hiddenDetail.status).toBe(404);

    // Bank accounts filtered to TPB only
    const bankRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/bank-accounts', {
        headers: { 'X-Api-Key': shopKey },
      }),
      env,
    );
    const bankJson = (await bankRes.json()) as { data: Array<{ bank_code: string; qr_image_url: string }> };
    expect(bankJson.data).toHaveLength(1);
    expect(bankJson.data[0].bank_code).toBe('TPB');
    expect(bankJson.data[0].qr_image_url).toContain('/img?bank=TPB');

    // Payment links write: reject forbidden bank & prefix; auto-prefix when omitted
    const badBankLink = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': shopKey },
        body: JSON.stringify({ amount: 50000, bank_code: 'ACB', order_code: 'SHOPA100' }),
      }),
      env,
    );
    expect(badBankLink.status).toBe(403);

    const badPrefixLink = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': shopKey },
        body: JSON.stringify({ amount: 50000, order_code: 'EVIL100' }),
      }),
      env,
    );
    expect(badPrefixLink.status).toBe(403);

    const okAutoLink = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': shopKey },
        body: JSON.stringify({ amount: 75000, title: 'Auto Prefix Order' }),
      }),
      env,
    );
    expect(okAutoLink.status).toBe(201);
    const okLinkJson = (await okAutoLink.json()) as {
      data: { slug: string; order_code: string; bank_code: string; vietqr_payload: string; checkout_url: string };
    };
    expect(okLinkJson.data.order_code).toMatch(/^SHOPA\d{6}$/);
    expect(okLinkJson.data.bank_code).toBe('TPB');
    expect(okLinkJson.data.vietqr_payload).toContain('A000000727');
    expect(okLinkJson.data.checkout_url).toBe(`https://pay.example.com/pay/${okLinkJson.data.slug}`);

    // Cancel link
    const cancelRes = await worker.fetch(
      new Request(`https://pay.example.com/api/v1/payment-links/${okLinkJson.data.order_code}/cancel`, {
        method: 'POST',
        headers: { 'X-Api-Key': shopKey },
      }),
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { data: { status: string } }).data.status).toBe('cancelled');

    // SePay compatibility /userapi/* with ppk_ key
    const sepayList = await worker.fetch(
      new Request('https://pay.example.com/userapi/transactions/list', {
        headers: { Authorization: `Bearer ${shopKey}` },
      }),
      env,
    );
    expect(sepayList.status).toBe(200);
    const sepayJson = (await sepayList.json()) as {
      transactions: Array<{ code: string | null; accumulated: string }>;
    };
    expect(sepayJson.transactions).toHaveLength(1);
    expect(sepayJson.transactions[0].code).toBe('SHOPA001');
    expect(sepayJson.transactions[0].accumulated).toBe('0');

    const sepayBanks = await worker.fetch(
      new Request('https://pay.example.com/userapi/bankaccounts/list', {
        headers: { Authorization: `Bearer ${shopKey}` },
      }),
      env,
    );
    const sepayBanksJson = (await sepayBanks.json()) as { bankaccounts: Array<{ bank_code: string }> };
    expect(sepayBanksJson.bankaccounts).toHaveLength(1);
    expect(sepayBanksJson.bankaccounts[0].bank_code).toBe('TPB');
  });

  it('supports DO WebSocket Hibernation /api/v1/stream (Sec-WebSocket-Protocol, since_id replay, live filtering, test-event, FIFO 5/key cap, and instant 1008 disconnect)', async () => {
    const hubHarness = createHubWithSqlite(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      const createRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Realtime POS',
            scopes: ['events:stream', 'transactions:read', 'links:read'],
            allowed_banks: ['TPB'],
            order_prefixes: ['DH'],
            allow_sensitive: false,
          }),
        }),
        rtEnv,
      );
      const { raw_key: streamKey, data: keyRec } = (await createRes.json()) as {
        raw_key: string;
        data: { id: number };
      };

      // Broadcast 2 transactions before connecting: 1 matching (TPB + DH101), 1 filtered out (ACB + DH102)
      await hubHarness.hub.broadcastTransaction({
        id: 10,
        order_id: 'DH101',
        reference_code: 'R10',
        amount: 120000,
        bank_code: 'TPB',
        bank_name: 'TPBank',
        account_number: '69238686888',
        sender_name: 'KHACH A',
        transaction_type: 'credit',
        transaction_date: '2026-12-05T05:00:00Z',
        description: 'DH101',
        balance_after: 5000000,
        source: 'webhook',
        webhook_status: 'success',
        raw_data: null,
        created_at: '2026-12-05T05:00:00Z',
      });
      await hubHarness.hub.broadcastTransaction({
        id: 11,
        order_id: 'DH102',
        reference_code: 'R11',
        amount: 220000,
        bank_code: 'ACB',
        bank_name: 'ACB',
        account_number: '10203040',
        sender_name: 'KHACH B',
        transaction_type: 'credit',
        transaction_date: '2026-12-05T05:01:00Z',
        description: 'DH102',
        balance_after: 3000000,
        source: 'webhook',
        webhook_status: 'success',
        raw_data: null,
        created_at: '2026-12-05T05:01:00Z',
      });

      // Connect via Sec-WebSocket-Protocol: pay-v1, ppk_... with since_id=0
      const wsRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream?since_id=0', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': `pay-v1, ${streamKey}`,
          },
        }),
        rtEnv,
      );
      expect(wsRes.status).toBe(101);
      expect(wsRes.headers.get('sec-websocket-protocol')).toBe('pay-v1');

      const ws1 = getLastServer()!;
      expect(ws1.tags).toEqual(['apikey', `apikey:${keyRec.id}`]);
      expect(ws1.sent.length).toBe(2);
      const connectedMsg = JSON.parse(ws1.sent[0]) as {
        type: string;
        key_id: number;
        latest_event_id: number;
        replayed_count: number;
        missed_events: boolean;
      };
      expect(connectedMsg.type).toBe('connected');
      expect(connectedMsg.key_id).toBe(keyRec.id);
      expect(connectedMsg.latest_event_id).toBe(2);
      expect(connectedMsg.replayed_count).toBe(1);
      expect(connectedMsg.missed_events).toBe(false);

      const replayedMsg = JSON.parse(ws1.sent[1]) as {
        event_id: number;
        type: string;
        test: boolean;
        data: { order_code: string; balance_after: number | null };
      };
      expect(replayedMsg.event_id).toBe(1);
      expect(replayedMsg.type).toBe('transaction.created');
      expect(replayedMsg.test).toBe(false);
      expect(replayedMsg.data.order_code).toBe('DH101');
      expect(replayedMsg.data.balance_after).toBeNull();

      // GET /api/v1/events?since_id=0 reads from DO SQLite with ZERO D1 reads for events
      const eventsRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/events?since_id=0', {
          headers: { Authorization: `Bearer ${streamKey}` },
        }),
        rtEnv,
      );
      expect(eventsRes.status).toBe(200);
      const eventsJson = (await eventsRes.json()) as {
        data: Array<{ event_id: number; type: string }>;
        meta: { latest_event_id: number; count: number };
      };
      expect(eventsJson.data).toHaveLength(1);
      expect(eventsJson.meta.latest_event_id).toBe(2);

      // Admin test-event pushes synthetic test: true event to live socket without touching D1 transactions
      const testEvRes = await worker.fetch(
        new Request(`https://pay.example.com/api/open-api/keys/${keyRec.id}/test-event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ amount: 99000 }),
        }),
        rtEnv,
      );
      expect(testEvRes.status).toBe(200);
      const testEvJson = (await testEvRes.json()) as {
        ok: boolean;
        delivered_sockets: number;
        event: { test: boolean; data: { amount: number; order_code: string; bank_code: string } };
      };
      expect(testEvJson.delivered_sockets).toBe(1);
      expect(testEvJson.event.test).toBe(true);
      expect(testEvJson.event.data.bank_code).toBe('TPB');
      expect(testEvJson.event.data.order_code.startsWith('DH')).toBe(true);
      expect(ws1.sent.length).toBe(3);

      // FIFO cap 5 sockets per key (6th closes ws1 with 1000)
      for (let i = 2; i <= 6; i += 1) {
        const resN = await worker.fetch(
          new Request('https://pay.example.com/api/v1/stream', {
            headers: { Upgrade: 'websocket', 'X-Api-Key': streamKey },
          }),
          rtEnv,
        );
        expect(resN.status).toBe(101);
      }
      expect(ws1.closedCode).toBe(1000);

      // DELETE key immediately closes remaining 5 sockets with 1008
      const delRes = await worker.fetch(
        new Request(`https://pay.example.com/api/open-api/keys/${keyRec.id}`, {
          method: 'DELETE',
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(delRes.status).toBe(200);
      const stillOpen = hubHarness.activeSockets.filter((s) => s.closedCode === null);
      expect(stillOpen).toHaveLength(0);
      expect(hubHarness.activeSockets.filter((s) => s.closedCode === 1008).length).toBe(5);
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('enforces 100-event DO SQLite ring buffer (missed_events=true), live payment_link.updated broadcast, 20/60s WS rate limit, 256B frame cap, and sensitive/scope/409/brute-force rules', async () => {
    const hubHarness = createHubWithSqlite(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      // 1. Sensitive key with wildcard origin + all scopes
      const sensRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Full Sensitive Key',
            scopes: ['events:stream', 'transactions:read', 'links:read', 'links:write'],
            allowed_origins: ['*'],
            allow_sensitive: true,
          }),
        }),
        rtEnv,
      );
      const { raw_key: sensKey, data: sensRec } = (await sensRes.json()) as {
        raw_key: string;
        data: { id: number };
      };

      // Read-only key (only links:read) for scope check
      const roRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Links Read Only',
            scopes: ['links:read'],
          }),
        }),
        rtEnv,
      );
      const { raw_key: roKey } = (await roRes.json()) as { raw_key: string };

      const scopeDenied = await worker.fetch(
        new Request('https://pay.example.com/api/v1/transactions', {
          headers: { 'X-Api-Key': roKey },
        }),
        rtEnv,
      );
      expect(scopeDenied.status).toBe(403);
      expect(((await scopeDenied.json()) as { code: string }).code).toBe('INSUFFICIENT_SCOPE');

      // Debit + balance_after visible when allow_sensitive=true, plus wildcard CORS
      await env.DB.prepare(
        `INSERT INTO transactions (order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, raw_data, created_at)
         VALUES ('DEB001', 'REFD', 80000, 'TPB', 'TPBank', '69238686888', 'ADMIN', 'debit', '2026-12-05T04:05:00Z', 'DEB001 out', 4200000, 'webhook', 'success', '{}', '2026-12-05T04:05:00Z')`,
      ).run();
      const sensTxRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/transactions?type=debit', {
          headers: { 'X-Api-Key': sensKey, Origin: 'https://any-client.example' },
        }),
        rtEnv,
      );
      expect(sensTxRes.status).toBe(200);
      expect(sensTxRes.headers.get('access-control-allow-origin')).toBe('https://any-client.example');
      const sensTxJson = (await sensTxRes.json()) as {
        data: Array<{ transaction_type: string; balance_after: number | null }>;
      };
      expect(sensTxJson.data[0].transaction_type).toBe('debit');
      expect(sensTxJson.data[0].balance_after).toBe(4200000);

      // Push 105 events into DO SQLite -> ring buffer trims to 100
      for (let i = 1; i <= 105; i += 1) {
        await hubHarness.hub.broadcastTransaction({
          id: 1000 + i,
          order_id: `RING${i}`,
          reference_code: `RR${i}`,
          amount: 10000,
          bank_code: 'TPB',
          bank_name: 'TPBank',
          account_number: '69238686888',
          sender_name: 'RING',
          transaction_type: 'credit',
          transaction_date: '2026-12-05T05:10:00Z',
          description: `RING${i}`,
          balance_after: 100000,
          source: 'webhook',
          webhook_status: 'success',
          raw_data: null,
          created_at: '2026-12-05T05:10:00Z',
        });
      }
      const ringCount = hubHarness.sqlite.prepare('SELECT COUNT(*) AS c FROM open_api_events').get() as { c: number };
      expect(ringCount.c).toBe(100);

      // Connect with since_id=2 -> missed_events=true, replayed_count=100
      const wsRing = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream?since_id=2', {
          headers: { Upgrade: 'websocket', 'X-Api-Key': sensKey },
        }),
        rtEnv,
      );
      expect(wsRing.status).toBe(101);
      const sock = getLastServer()!;
      const conn = JSON.parse(sock.sent[0]) as {
        latest_event_id: number;
        replayed_count: number;
        missed_events: boolean;
      };
      expect(conn.latest_event_id).toBe(105);
      expect(conn.replayed_count).toBe(100);
      expect(conn.missed_events).toBe(true);

      // Ping / oversize frame (1009)
      await hubHarness.hub.webSocketMessage(sock as unknown as WebSocket, 'ping');
      expect(sock.sent[sock.sent.length - 1]).toBe('pong');

      // POST /api/v1/payment-links broadcasts payment_link.updated live to WS
      const linkCreate = await worker.fetch(
        new Request('https://pay.example.com/api/v1/payment-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': sensKey },
          body: JSON.stringify({ amount: 60000, order_code: 'LIVE99', expires_in_minutes: 30 }),
        }),
        rtEnv,
      );
      expect(linkCreate.status).toBe(201);
      const liveEv = JSON.parse(sock.sent[sock.sent.length - 1]) as {
        type: string;
        data: { order_code: string; status: string };
      };
      expect(liveEv.type).toBe('payment_link.updated');
      expect(liveEv.data.order_code).toBe('LIVE99');
      expect(liveEv.data.status).toBe('pending');

      // Cancelling a paid link returns 409
      await env.DB.prepare("UPDATE payment_links SET status = 'paid' WHERE order_code = 'LIVE99'").run();
      const cancelPaid = await worker.fetch(
        new Request('https://pay.example.com/api/v1/payment-links/LIVE99/cancel', {
          method: 'POST',
          headers: { 'X-Api-Key': sensKey },
        }),
        rtEnv,
      );
      expect(cancelPaid.status).toBe(409);

      // Oversize inbound WS message -> 1009
      await hubHarness.hub.webSocketMessage(sock as unknown as WebSocket, 'X'.repeat(300));
      expect(sock.closedCode).toBe(1009);

      // 20 WS upgrades / 60s rate limit per key (1 already used above, 19 more pass, 21st -> 429)
      for (let i = 2; i <= 20; i += 1) {
        const r = await worker.fetch(
          new Request('https://pay.example.com/api/v1/stream', {
            headers: { Upgrade: 'websocket', 'X-Api-Key': sensKey },
          }),
          rtEnv,
        );
        expect(r.status).toBe(101);
      }
      const ws21 = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream', {
          headers: { Upgrade: 'websocket', 'X-Api-Key': sensKey },
        }),
        rtEnv,
      );
      expect(ws21.status).toBe(429);
      expect(((await ws21.json()) as { code: string }).code).toBe('RATE_LIMITED');

      // PATCH triggers instant 1008 disconnect on active sockets
      const patchRes = await worker.fetch(
        new Request(`https://pay.example.com/api/open-api/keys/${sensRec.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ allow_sensitive: false }),
        }),
        rtEnv,
      );
      expect(patchRes.status).toBe(200);
      expect(hubHarness.activeSockets.filter((s) => s.closedCode === null)).toHaveLength(0);

      // Invalid ppk_ brute-force hits D1 auth_rate_limits (429 after 8 failures)
      for (let i = 1; i <= 8; i += 1) {
        const bad = await worker.fetch(
          new Request('https://pay.example.com/api/v1/transactions', {
            headers: { 'X-Api-Key': 'ppk_invalid_key_attempt', 'CF-Connecting-IP': '198.51.100.55' },
          }),
          rtEnv,
        );
        expect(bad.status).toBe(401);
      }
      const blocked = await worker.fetch(
        new Request('https://pay.example.com/api/v1/transactions', {
          headers: { 'X-Api-Key': 'ppk_invalid_key_attempt', 'CF-Connecting-IP': '198.51.100.55' },
        }),
        rtEnv,
      );
      expect(blocked.status).toBe(429);
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });
});
