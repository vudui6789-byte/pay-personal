import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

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

function buildRawMime(params: {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  body: string;
}): ArrayBuffer {
  const raw = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${params.subject}`,
    `Message-ID: ${params.messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    params.body,
  ].join('\r\n');
  return new TextEncoder().encode(raw).buffer;
}

describe('Cloudflare Email Routing Auto-Bind & Worker Email Handler', () => {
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

  it('rejects unauthenticated auto-bind and resolves subdomain -> parent Cloudflare zone idempotently', async () => {
    const unauth = await worker.fetch(
      new Request('http://localhost/api/email-routing/auto-bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: 'notify.myshop.vn', api_token: 'cf_tok_12345678901234567890' }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const origFetch = globalThis.fetch;
    let existingRules: Array<{
      id: string;
      matchers: Array<{ type: string; field: string; value: string }>;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.startsWith('https://api.cloudflare.com/client/v4')) {
        return origFetch(input, init);
      }
      const method = (init?.method || 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.includes('/zones?name=notify.myshop.vn')) {
        return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
      }
      if (url.includes('/zones?name=myshop.vn')) {
        return new Response(
          JSON.stringify({ success: true, result: [{ id: 'zone_abc123', name: 'myshop.vn', status: 'active' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/zones/zone_abc123/email/routing/dns') && method === 'POST') {
        return new Response(JSON.stringify({ success: true, result: { enabled: true, status: 'ready' } }), {
          status: 200,
        });
      }
      if (url.includes('/zones/zone_abc123/email/routing/rules?') && method === 'GET') {
        return new Response(JSON.stringify({ success: true, result: existingRules }), { status: 200 });
      }
      if (url.endsWith('/zones/zone_abc123/email/routing/rules') && method === 'POST') {
        existingRules = [
          {
            id: 'rule_created_1',
            matchers: [{ type: 'literal', field: 'to', value: 'pay@notify.myshop.vn' }],
          },
        ];
        return new Response(JSON.stringify({ success: true, result: { id: 'rule_created_1' } }), {
          status: 200,
        });
      }
      if (url.endsWith('/zones/zone_abc123/email/routing/rules/rule_created_1') && method === 'PUT') {
        return new Response(JSON.stringify({ success: true, result: { id: 'rule_created_1' } }), {
          status: 200,
        });
      }
      if (url.endsWith('/zones/zone_abc123/email/routing/rules/catch_all') && method === 'PUT') {
        return new Response(JSON.stringify({ success: true, result: { id: 'catch_all' } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: 'Unexpected URL' }] }), {
        status: 400,
      });
    });

    // 1. First bind creates literal rule on parent zone for subdomain
    const res1 = await worker.fetch(
      new Request('http://localhost/api/email-routing/auto-bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          domain: 'notify.myshop.vn',
          local_part: 'pay',
          worker_name: 'pay-personal',
          backup_forward_to: 'owner@gmail.com',
          api_token: 'cf_secret_token_never_persist_123456',
        }),
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      data: {
        zone_name: string;
        email_address: string;
        mode: string;
        settings: { inbound_email_address: string; email_backup_forward_to: string };
      };
    };
    expect(json1.data.zone_name).toBe('myshop.vn');
    expect(json1.data.email_address).toBe('pay@notify.myshop.vn');
    expect(json1.data.mode).toBe('created');
    expect(json1.data.settings.inbound_email_address).toBe('pay@notify.myshop.vn');
    expect(json1.data.settings.email_backup_forward_to).toBe('owner@gmail.com');

    // Ensure Cloudflare API token is NEVER persisted in D1 settings table
    const storedRows = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
    const serialized = JSON.stringify(storedRows.results);
    expect(serialized).not.toContain('cf_secret_token_never_persist_123456');

    // 2. Re-binding same literal address updates existing rule cleanly
    const res2 = await worker.fetch(
      new Request('http://localhost/api/email-routing/auto-bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          domain: 'notify.myshop.vn',
          local_part: 'pay',
          api_token: 'cf_secret_token_never_persist_123456',
        }),
      }),
      env,
    );
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as { data: { mode: string } };
    expect(json2.data.mode).toBe('updated');

    // 3. Catch-all mode updates catch_all rule
    const res3 = await worker.fetch(
      new Request('http://localhost/api/email-routing/auto-bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          domain: 'notify.myshop.vn',
          catch_all: true,
          api_token: 'cf_secret_token_never_persist_123456',
        }),
      }),
      env,
    );
    expect(res3.status).toBe(200);
    const json3 = (await res3.json()) as { data: { email_address: string; mode: string } };
    expect(json3.data.email_address).toBe('*@notify.myshop.vn');
    expect(json3.data.mode).toBe('catch_all');
    expect(calls.some((c) => c.url.endsWith('/rules/catch_all') && c.method === 'PUT')).toBe(true);
  });

  it('ingests MIME email via worker.email(), deduplicates SMTP retries, and forwards backup copy safely', async () => {
    // Enable backup forwarding in settings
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

    const makeMessage = (rejectForward = false) => {
      const buf = buildRawMime({
        from: 'no-reply@cake.vn',
        to: 'pay@notify.myshop.vn',
        subject: '[CAKE] Thong bao giao dich thanh cong',
        messageId: '<cake-retry-001@cake.vn>',
        body: 'Tai khoan nhan: 0901234567\nTen nguoi chuyen: TRAN THI B\nSo tien: +320.000 d\nNoi dung giao dich: DH8821 thanh toan',
      });
      const forwardMock = vi.fn(async () => {
        if (rejectForward) throw new Error('Destination address not verified');
      });
      const msg = {
        from: 'bounce@cake.vn',
        to: 'pay@notify.myshop.vn',
        rawSize: buf.byteLength,
        raw: new Response(buf).body!,
        headers: new Headers({
          'authentication-results': 'mx.cloudflare.net; spf=pass smtp.mailfrom=cake.vn; dkim=pass header.d=cake.vn; dmarc=pass',
        }),
        forward: forwardMock,
        reply: vi.fn(),
        setReject: vi.fn(),
      } as unknown as ForwardableEmailMessage;
      return { msg, forwardMock };
    };

    const backgroundTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        backgroundTasks.push(p);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const first = makeMessage(false);
    await worker.email(first.msg, env, ctx);
    await Promise.allSettled(backgroundTasks);

    expect(first.forwardMock).toHaveBeenCalledWith('owner@gmail.com');

    // Retry delivery with identical Message-ID + unverified forward failure must still NOT throw or duplicate tx
    const retry = makeMessage(true);
    await worker.email(retry.msg, env, ctx);
    await Promise.allSettled(backgroundTasks);

    const txRes = await worker.fetch(
      new Request('http://localhost/api/transactions', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const txJson = (await txRes.json()) as {
      data: Array<{ amount: number; bank_code: string; order_id: string | null }>;
    };
    expect(txJson.data).toHaveLength(1);
    expect(txJson.data[0].amount).toBe(320000);
    expect(txJson.data[0].bank_code).toBe('CAKE');
    expect(txJson.data[0].order_id).toBe('DH8821');
  });
});
