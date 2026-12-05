import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION } from '../src/shared/version';
import * as sharedOpenApi from '../src/shared/open-api';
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
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

function createHubWithSqlite(env: Env) {
  const sqlite = new DatabaseSync(':memory:');
  const activeSockets: Array<{
    sent: string[];
    closedCode: number | null;
    closedReason: string | null;
    attachment: unknown;
    tags: string[];
    send: (msg: string) => void;
    close: (code?: number, reason?: string) => void;
    serializeAttachment: (val: unknown) => void;
    deserializeAttachment: () => unknown;
  }> = [];
  const origWsPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;

  const execSql = (query: string, ...params: unknown[]) => {
    const trimmed = query.trim();
    const isSelect = /^(?:SELECT|PRAGMA|WITH)/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    const stmt = sqlite.prepare(trimmed);
    const bound = params.map((p) => (p === undefined ? null : p)) as Array<string | number | bigint | Uint8Array | null>;
    if (isSelect) {
      return { toArray: () => stmt.all(...bound) as Record<string, unknown>[] };
    }
    stmt.run(...bound);
    return { toArray: () => [] };
  };

  const state = {
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      void fn();
    },
    storage: {
      sql: { exec: execSql },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    setWebSocketAutoResponse: () => {},
    acceptWebSocket: (ws: (typeof activeSockets)[number], tags: string[] = []) => {
      ws.tags = [...tags];
      activeSockets.push(ws);
    },
    getTags: (ws: (typeof activeSockets)[number]) => ws.tags || [],
    getWebSockets: (tag?: string) => {
      const open = activeSockets.filter((s) => s.closedCode === null);
      if (!tag) return open as unknown as WebSocket[];
      return open.filter((s) => s.tags.includes(tag)) as unknown as WebSocket[];
    },
  } as unknown as DurableObjectState;

  const hub = new RealtimeHub(state, env);

  const installWsPairShim = () => {
    let lastServer: (typeof activeSockets)[number] | null = null;
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = class {
      0: unknown;
      1: unknown;
      constructor() {
        const sent: string[] = [];
        const clientObj = {
          sent,
          closedCode: null as number | null,
          closedReason: null as string | null,
          close: (code = 1000, reason = '') => {
            clientObj.closedCode = code;
            serverObj.closedCode = code;
            serverObj.closedReason = reason;
          },
        };
        const serverObj: (typeof activeSockets)[number] = {
          sent,
          closedCode: null,
          closedReason: null,
          attachment: null,
          tags: [],
          send: (msg: string) => {
            if (serverObj.closedCode !== null) throw new Error('Socket closed');
            sent.push(msg);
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

  return {
    hub,
    installWsPairShim,
    restoreWsPairShim: () => {
      (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = origWsPair;
    },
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

describe('Security & Optimization Audit Remediations v1.3.1 (F-001 .. F-005)', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'audit-131-admin-password',
      SESSION_SECRET: 'audit-131-session-secret',
      INGEST_SECRET: 'pp_live_audit_131_ingest',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Audit 1.3.1',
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

  it('F-001: enforces 16KB body limit (413) and strict amount/discount/expires_in_minutes/string bounds on POST /api/v1/payment-links', async () => {
    const keyRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Link Bounds Tester',
          scopes: ['links:read', 'links:write'],
        }),
      }),
      env,
    );
    const { raw_key: rawKey } = (await keyRes.json()) as { raw_key: string };

    // 1. Oversized body (> 16 KB) rejected with 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({ amount: 50000, title: 'A'.repeat(24 * 1024) });
    const hugeRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: hugeBody,
      }),
      env,
    );
    expect(hugeRes.status).toBe(413);
    expect(((await hugeRes.json()) as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');

    // 2. Extreme expires_in_minutes (> 43200 = 30 days) or <= 0 rejected cleanly with 400 (not 500 RangeError)
    const hugeExpRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: JSON.stringify({ amount: 50000, expires_in_minutes: 999999999999 }),
      }),
      env,
    );
    expect(hugeExpRes.status).toBe(400);
    expect(((await hugeExpRes.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    const zeroExpRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: JSON.stringify({ amount: 50000, expires_in_minutes: 0 }),
      }),
      env,
    );
    expect(zeroExpRes.status).toBe(400);

    // 3. Unrealistic amount > 10_000_000_000 rejected with 400 VALIDATION_ERROR
    const hugeAmtRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: JSON.stringify({ amount: 99_000_000_000 }),
      }),
      env,
    );
    expect(hugeAmtRes.status).toBe(400);
    expect(((await hugeAmtRes.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    // 4. discount > amount rejected with 400 VALIDATION_ERROR
    const badDiscRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: JSON.stringify({ amount: 50000, discount: 60000 }),
      }),
      env,
    );
    expect(badDiscRes.status).toBe(400);
    expect(((await badDiscRes.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    // 5. title (<= 160) & customer_name (<= 120) clamped safely
    const clampRes = await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': rawKey },
        body: JSON.stringify({
          amount: 50000,
          title: 'T'.repeat(300),
          customer_name: 'C'.repeat(250),
          expires_in_minutes: 60,
        }),
      }),
      env,
    );
    expect(clampRes.status).toBe(201);
    const clamped = (await clampRes.json()) as { data: { title: string; customer_name: string } };
    expect(clamped.data.title.length).toBeLessThanOrEqual(160);
    expect(clamped.data.customer_name.length).toBeLessThanOrEqual(120);
  });

  it('F-002: extracts and reconciles custom Open API key order_prefixes (X_, Z9901) on ingest even when global settings only list DH/HD', async () => {
    const hubHarness = createHubWithSqlite(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      const keyRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Custom Prefix Shop X',
            scopes: ['events:stream', 'transactions:read', 'links:read', 'links:write'],
            order_prefixes: ['X_', 'Z'],
          }),
        }),
        rtEnv,
      );
      const { raw_key: shopXKey } = (await keyRes.json()) as { raw_key: string };

      const wsRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream', {
          headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `pay-v1, ${shopXKey}` },
        }),
        rtEnv,
      );
      expect(wsRes.status).toBe(101);
      const sock = getLastServer()!;

      // Ingest bank notification carrying custom 1-letter+underscore prefix `X_AB1` (fails generic regex unless API key prefixes are merged!)
      const ingest1 = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': rtEnv.INGEST_SECRET! },
          body: JSON.stringify({
            event_id: 'shopx-ev-1',
            bank: 'TPB',
            sender: 'TPBank',
            text: 'TPBank: +150,000 VND TK 69238686888. ND: X_AB1 thanh toan',
          }),
        }),
        rtEnv,
      );
      expect(ingest1.status).toBe(200);

      // Must be visible in REST /api/v1/transactions, SePay /userapi/transactions/list, AND live WebSocket!
      const txListRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/transactions', {
          headers: { 'X-Api-Key': shopXKey },
        }),
        rtEnv,
      );
      const txList = (await txListRes.json()) as { data: Array<{ order_code: string | null }> };
      expect(txList.data.length).toBe(1);
      expect(txList.data[0].order_code).toBe('X_AB1');

      const sepayRes = await worker.fetch(
        new Request('https://pay.example.com/userapi/transactions/list', {
          headers: { Authorization: `Bearer ${shopXKey}` },
        }),
        rtEnv,
      );
      const sepayJson = (await sepayRes.json()) as { transactions: Array<{ code: string | null }> };
      expect(sepayJson.transactions.length).toBe(1);
      expect(sepayJson.transactions[0].code).toBe('X_AB1');

      const txFrames = sock.sent
        .map((s) => JSON.parse(s) as { type: string; data?: { order_code?: string } })
        .filter((m) => m.type === 'transaction.created');
      expect(txFrames.some((f) => f.data?.order_code === 'X_AB1')).toBe(true);

      // Also test payment_link reconciliation when code uses single-digit/letter `Z9901` (not matched by generic 2-letter regex, reconciles via link description scan & backfills order_id)
      const linkCreate = await worker.fetch(
        new Request('https://pay.example.com/api/v1/payment-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': shopXKey },
          body: JSON.stringify({ amount: 90000, order_code: 'Z9901' }),
        }),
        rtEnv,
      );
      expect(linkCreate.status).toBe(201);

      const ingest2 = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': rtEnv.INGEST_SECRET! },
          body: JSON.stringify({
            event_id: 'shopx-ev-2',
            bank: 'TPB',
            sender: 'TPBank',
            text: 'TPBank: +90,000 VND. Noi dung: Z9901',
          }),
        }),
        rtEnv,
      );
      expect(ingest2.status).toBe(200);
      const txList2 = (await (
        await worker.fetch(
          new Request('https://pay.example.com/api/v1/transactions', {
            headers: { 'X-Api-Key': shopXKey },
          }),
          rtEnv,
        )
      ).json()) as { data: Array<{ order_code: string | null }> };
      expect(txList2.data.some((t) => t.order_code === 'Z9901')).toBe(true);
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('F-003: blocks all query secret leak variants, requires pay-v1 subprotocol pairing, allows links:read WS stream isolation, and attaches SePay CORS', async () => {
    const hubHarness = createHubWithSqlite(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      const linksKeyRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Links Only Widget',
            scopes: ['links:read'],
            allowed_origins: ['https://shop.example.com'],
          }),
        }),
        rtEnv,
      );
      const { raw_key: linksKey } = (await linksKeyRes.json()) as { raw_key: string };

      const txKeyRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'SePay Browser Key',
            scopes: ['transactions:read', 'links:write'],
            allowed_origins: ['https://shop.example.com'],
          }),
        }),
        rtEnv,
      );
      const { raw_key: txKey } = (await txKeyRes.json()) as { raw_key: string };

      // 1. Block query param leak variants even when header auth is present
      for (const badUrl of [
        `https://pay.example.com/api/v1/payment-links?apiKey=${linksKey}`,
        `https://pay.example.com/api/v1/payment-links?token=${linksKey}`,
        `https://pay.example.com/api/v1/payment-links?access_token=${linksKey}`,
        `https://pay.example.com/api/v1/payment-links?foo=${linksKey}`,
      ]) {
        const res = await worker.fetch(
          new Request(badUrl, { headers: { Authorization: `Bearer ${linksKey}` } }),
          rtEnv,
        );
        expect(res.status).toBe(401);
        expect(((await res.json()) as { code: string }).code).toBe('QUERY_KEY_FORBIDDEN');
      }

      // 2. Reject Sec-WebSocket-Protocol with ppk_ when 'pay-v1' protocol is omitted
      const badProtoRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream', {
          headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': linksKey },
        }),
        rtEnv,
      );
      expect(badProtoRes.status).toBe(401);

      // 3. Key with ONLY links:read can open /api/v1/stream, receives payment_link.updated, NEVER receives transaction.created
      const okLinksWs = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': `pay-v1, ${linksKey}`,
            Origin: 'https://shop.example.com',
          },
        }),
        rtEnv,
      );
      expect(okLinksWs.status).toBe(101);
      const linksSock = getLastServer()!;

      await hubHarness.hub.broadcastTransaction({
        id: 500,
        order_id: 'DH500',
        reference_code: 'R500',
        amount: 100000,
        bank_code: 'TPB',
        bank_name: 'TPBank',
        account_number: '69238686888',
        sender_name: 'A',
        transaction_type: 'credit',
        transaction_date: '2026-12-05T06:00:00Z',
        description: 'DH500',
        balance_after: 1000000,
        source: 'webhook',
        webhook_status: 'success',
        raw_data: null,
        created_at: '2026-12-05T06:00:00Z',
      });
      await worker.fetch(
        new Request('https://pay.example.com/api/v1/payment-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Api-Key': txKey },
          body: JSON.stringify({ amount: 45000, order_code: 'DH501' }),
        }),
        rtEnv,
      );

      const parsedFrames = linksSock.sent.map((s) => JSON.parse(s) as { type: string });
      expect(parsedFrames.some((f) => f.type === 'transaction.created')).toBe(false);
      expect(parsedFrames.some((f) => f.type === 'payment_link.updated')).toBe(true);

      // 4. SePay /userapi/* CORS preflight & CORS header on authenticated ppk_ requests
      const sepayOpt = await worker.fetch(
        new Request('https://pay.example.com/userapi/transactions/list', {
          method: 'OPTIONS',
          headers: { Origin: 'https://shop.example.com' },
        }),
        rtEnv,
      );
      expect(sepayOpt.status).toBe(204);
      expect(sepayOpt.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');

      const sepayCorsGet = await worker.fetch(
        new Request('https://pay.example.com/userapi/transactions/list', {
          headers: { Authorization: `Bearer ${txKey}`, Origin: 'https://shop.example.com' },
        }),
        rtEnv,
      );
      expect(sepayCorsGet.status).toBe(200);
      expect(sepayCorsGet.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('F-004: uses B-tree index-friendly SQL predicates (no LOWER()/UPPER() column wraps) and dynamic APP_VERSION in OpenAPI spec', async () => {
    const keyRes = await worker.fetch(
      new Request('https://pay.example.com/api/open-api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'SQL Index Spy',
          scopes: ['transactions:read', 'links:read', 'links:write'],
          allowed_banks: ['TPB'],
          order_prefixes: ['DH'],
        }),
      }),
      env,
    );
    const { raw_key: rawKey } = (await keyRes.json()) as { raw_key: string };

    // Warm auth cache
    await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions', { headers: { 'X-Api-Key': rawKey } }),
      env,
    );

    const queries: string[] = [];
    const origPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      queries.push(sql);
      return origPrepare(sql);
    });

    await worker.fetch(
      new Request('https://pay.example.com/api/v1/transactions?bank_code=TPB&order_code=DH100', {
        headers: { 'X-Api-Key': rawKey },
      }),
      env,
    );
    await worker.fetch(
      new Request('https://pay.example.com/api/v1/payment-links/DH100', {
        headers: { 'X-Api-Key': rawKey },
      }),
      env,
    );

    expect(queries.some((q) => /(?:UPPER|LOWER)\s*\(\s*(?:bank_code|order_id|slug|order_code)\s*\)/i.test(q))).toBe(
      false,
    );

    const specRes = await worker.fetch(new Request('https://pay.example.com/api/v1/openapi.json'), env);
    const specJson = (await specRes.json()) as { info: { version: string } };
    expect(specJson.info.version).toBe(APP_VERSION);
  });

  it('F-005: exposes single-source shared helpers matchesIfNoneMatch and formatStoredOpenApiEventRow in src/shared/open-api.ts', () => {
    const mod = sharedOpenApi as Record<string, unknown>;
    expect(typeof mod.matchesIfNoneMatch).toBe('function');
    expect(typeof mod.formatStoredOpenApiEventRow).toBe('function');

    const matchesIfNoneMatch = mod.matchesIfNoneMatch as (header: string | null, etag: string) => boolean;
    expect(matchesIfNoneMatch('W/"abc123", "other"', '"abc123"')).toBe(true);
    expect(matchesIfNoneMatch('"wrong"', '"abc123"')).toBe(false);

    const formatRow = mod.formatStoredOpenApiEventRow as (
      row: { id: number; event_type: string; payload: string; created_at: string },
      key: {
        scopes: sharedOpenApi.OpenApiScope[];
        allowed_banks: string[];
        order_prefixes: string[];
        allow_sensitive: boolean;
      },
    ) => sharedOpenApi.OpenApiEventEnvelope | null;

    const ev = formatRow(
      {
        id: 7,
        event_type: 'transaction.created',
        created_at: '2026-12-05T06:00:00Z',
        payload: JSON.stringify({
          id: 99,
          order_id: 'DH99',
          reference_code: 'REF99',
          amount: 50000,
          bank_code: 'TPB',
          bank_name: 'TPBank',
          account_number: '69238686888',
          sender_name: 'TEST',
          transaction_type: 'credit',
          transaction_date: '2026-12-05T06:00:00Z',
          description: 'DH99',
          balance_after: 9000000,
          source: 'webhook',
          webhook_status: 'success',
          raw_data: '{"raw":1}',
          created_at: '2026-12-05T06:00:00Z',
        }),
      },
      { scopes: ['events:stream'], allowed_banks: ['TPB'], order_prefixes: ['DH'], allow_sensitive: false },
    );
    expect(ev?.event_id).toBe(7);
    expect((ev?.data as sharedOpenApi.OpenApiTransaction).balance_after).toBeNull();
  });
});
