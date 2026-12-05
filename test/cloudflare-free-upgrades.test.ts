import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { RealtimeHub } from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

function b64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDecode(str: string): Uint8Array {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob((str + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatU8(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

async function decryptWebPushAes128Gcm(
  payload: Uint8Array,
  uaKeyPair: CryptoKeyPair,
  authSecret: Uint8Array,
): Promise<string> {
  const salt = payload.subarray(0, 16);
  const idlen = payload[20];
  const asPubRaw = payload.subarray(21, 21 + idlen);
  const ciphertext = payload.subarray(21 + idlen);

  const asPubKey = await crypto.subtle.importKey(
    'raw',
    asPubRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ecdhBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: asPubKey },
    uaKeyPair.privateKey,
    256,
  );
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
  const te = new TextEncoder();
  const keyInfo = concatU8(te.encode('WebPush: info\0'), uaPubRaw, asPubRaw);

  const ecdhKey = await crypto.subtle.importKey('raw', ecdhBits, 'HKDF', false, ['deriveBits']);
  const ikmBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo },
    ecdhKey,
    256,
  );
  const prkKey = await crypto.subtle.importKey('raw', ikmBits, 'HKDF', false, ['deriveBits']);
  const cekBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('Content-Encoding: aes128gcm\0') },
    prkKey,
    128,
  );
  const nonceBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('Content-Encoding: nonce\0') },
    prkKey,
    96,
  );
  const aesKey = await crypto.subtle.importKey('raw', cekBits, 'AES-GCM', false, ['decrypt']);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(nonceBits), tagLength: 128 },
    aesKey,
    ciphertext,
  );
  const plain = new Uint8Array(plainBuf);
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end -= 1;
  if (end > 0 && plain[end - 1] === 2) end -= 1;
  return new TextDecoder().decode(plain.subarray(0, end));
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
  return `pp_session=${decodeURIComponent(match[1])}`;
}

function installMockEdgeCache() {
  const store = new Map<string, { body: ArrayBuffer; status: number; headers: Array<[string, string]> }>();
  const mockCache = {
    async match(req: Request | string): Promise<Response | undefined> {
      const key = typeof req === 'string' ? req : req.url;
      const hit = store.get(key);
      if (!hit) return undefined;
      return new Response(hit.body.slice(0), {
        status: hit.status,
        headers: new Headers(hit.headers),
      });
    },
    async put(req: Request | string, res: Response): Promise<void> {
      const cc = (res.headers.get('cache-control') || '').toLowerCase();
      // Emulate Cloudflare Cache API rule: private or no-store responses are NOT cached
      if (cc.includes('private') || cc.includes('no-store') || !cc.includes('max-age=')) {
        return;
      }
      const key = typeof req === 'string' ? req : req.url;
      const body = await res.arrayBuffer();
      store.set(key, {
        body,
        status: res.status,
        headers: Array.from(res.headers.entries()),
      });
    },
  };
  (globalThis as unknown as { caches?: unknown }).caches = { default: mockCache };
  return store;
}

describe('Cloudflare Free Power-Ups (Edge Cache, DO Alarms + WS, Web Push, AI Vision)', () => {
  let env: Env;
  let sessionCookie: string;
  let cacheStore: Map<string, { body: ArrayBuffer; status: number; headers: Array<[string, string]> }>;

  beforeEach(async () => {
    cacheStore = installMockEdgeCache();
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Cafe',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as unknown as { caches?: unknown }).caches;
  });

  it('caches /api/tts, owned /img QR PNGs, and /api/banks in Cloudflare Edge Cache with private HTTP headers and ETag 304', async () => {
    // 1. /api/tts requires auth first (401)
    const unauthTts = await worker.fetch(new Request('https://pay.example.com/api/tts?text=Xin%20chao'), env);
    expect(unauthTts.status).toBe(401);

    // Enable staff viewer so we can also test staff TTS cache reuse
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          staff_viewer_enabled: true,
          staff_viewer_token: 'stf_edge_cache_test_token',
        }),
      }),
      env,
    );

    const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02]);
    let upstreamTtsCalls = 0;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://translate.googleapis.com/translate_tts')) {
        upstreamTtsCalls += 1;
        return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return origFetch(input, init);
    });

    const tts1 = await worker.fetch(
      new Request('https://pay.example.com/api/tts?voice=google-vi&text=Da%20nhan%20mot%20tram%20nghin', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(tts1.status).toBe(200);
    expect(tts1.headers.get('x-edge-cache')).toBe('MISS');
    expect(tts1.headers.get('cache-control')).toContain('private');
    const ttsEtag = tts1.headers.get('etag');
    expect(ttsEtag).toBeTruthy();
    expect(upstreamTtsCalls).toBe(1);
    // Stored in Edge Cache with public Cache-Control
    expect(cacheStore.size).toBe(1);

    // Second request (as Staff) hits Edge Cache without calling upstream Google TTS again
    const tts2 = await worker.fetch(
      new Request(
        'https://pay.example.com/api/tts?voice=google-vi&text=Da%20nhan%20mot%20tram%20nghin&staff_token=stf_edge_cache_test_token',
      ),
      env,
    );
    expect(tts2.status).toBe(200);
    expect(tts2.headers.get('x-edge-cache')).toBe('HIT');
    expect(tts2.headers.get('cache-control')).toContain('private');
    expect(upstreamTtsCalls).toBe(1);

    // If-None-Match -> 304
    const tts304 = await worker.fetch(
      new Request('https://pay.example.com/api/tts?voice=google-vi&text=Da%20nhan%20mot%20tram%20nghin', {
        headers: { Cookie: sessionCookie, 'If-None-Match': ttsEtag! },
      }),
      env,
    );
    expect(tts304.status).toBe(304);

    // 2. /img Edge Cache for owned bank accounts (including Admin) + auto-invalidation on shop_name change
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

    const img1 = await worker.fetch(
      new Request('https://pay.example.com/img?bank=TPB&acc=69238686888&amount=50000&des=DH100', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(img1.status).toBe(200);
    expect(img1.headers.get('x-edge-cache')).toBe('MISS');

    const img2 = await worker.fetch(
      new Request('https://pay.example.com/img?bank=TPB&acc=69238686888&amount=50000&des=DH100', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(img2.status).toBe(200);
    expect(img2.headers.get('x-edge-cache')).toBe('HIT');

    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ shop_name: 'Tiem Banh Moi' }),
      }),
      env,
    );

    const imgAfterRename = await worker.fetch(
      new Request('https://pay.example.com/img?bank=TPB&acc=69238686888&amount=50000&des=DH100', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(imgAfterRename.status).toBe(200);
    expect(imgAfterRename.headers.get('x-edge-cache')).toBe('MISS');

    // 3. /api/banks ETag + 304
    const banks1 = await worker.fetch(new Request('https://pay.example.com/api/banks'), env);
    expect(banks1.status).toBe(200);
    const banksEtag = banks1.headers.get('etag');
    expect(banksEtag).toBeTruthy();
    expect(banks1.headers.get('cache-control')).toContain('max-age=');

    const banks304 = await worker.fetch(
      new Request('https://pay.example.com/api/banks', { headers: { 'If-None-Match': banksEtag! } }),
      env,
    );
    expect(banks304.status).toBe(304);
  });

  it('generates P-256 VAPID keys, encrypts RFC 8291 aes128gcm Web Push, enforces SSRF/Staff bank scopes, and revokes on logout/rotation', async () => {
    // 1. SW push & notificationclick handlers exist
    const swText = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');
    expect(swText).toContain("addEventListener('push'");
    expect(swText).toContain("addEventListener('notificationclick'");

    // 2. VAPID public key requires auth and never leaks private JWK in /api/settings
    const unauthKeyRes = await worker.fetch(new Request('https://pay.example.com/api/push/vapid-public-key'), env);
    expect(unauthKeyRes.status).toBe(401);

    const keyRes = await worker.fetch(
      new Request('https://pay.example.com/api/push/vapid-public-key', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(keyRes.status).toBe(200);
    const { data: keyData } = (await keyRes.json()) as { data: { public_key: string } };
    const vapidPubBytes = b64UrlDecode(keyData.public_key);
    expect(vapidPubBytes).toHaveLength(65);
    expect(vapidPubBytes[0]).toBe(0x04);

    const settingsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const settingsText = await settingsRes.text();
    expect(settingsText).not.toContain('vapid_private_jwk');

    // Enable staff viewer restricted to TPB only
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          staff_viewer_enabled: true,
          staff_viewer_token: 'stf_push_scope_token',
          staff_allowed_banks: ['TPB'],
        }),
      }),
      env,
    );

    // 3. Create real browser ECDH P-256 subscription keys
    const adminUaKeys = (await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    )) as CryptoKeyPair;
    const adminPubB64 = b64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', adminUaKeys.publicKey)));
    const adminAuth = crypto.getRandomValues(new Uint8Array(16));

    const staffUaKeys = (await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    )) as CryptoKeyPair;
    const staffPubB64 = b64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', staffUaKeys.publicKey)));
    const staffAuth = crypto.getRandomValues(new Uint8Array(16));

    // 4. SSRF blocking on /api/push/subscribe
    for (const evilEndpoint of [
      'https://127.0.0.1/push',
      'https://10.0.0.5/push',
      'http://push.example.com/1',
      'https://100.64.0.1/push',
    ]) {
      const badSub = await worker.fetch(
        new Request('https://pay.example.com/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            endpoint: evilEndpoint,
            keys: { p256dh: adminPubB64, auth: b64UrlEncode(adminAuth) },
          }),
        }),
        env,
      );
      expect(badSub.status).toBe(400);
    }

    // 5. Subscribe Admin and Staff
    const adminEndpoint = 'https://fcm.googleapis.com/fcm/send/admin-sub-1';
    const staffEndpoint = 'https://updates.push.services.mozilla.com/wpush/v2/staff-sub-1';
    const subAdminRes = await worker.fetch(
      new Request('https://pay.example.com/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          endpoint: adminEndpoint,
          keys: { p256dh: adminPubB64, auth: b64UrlEncode(adminAuth) },
        }),
      }),
      env,
    );
    expect(subAdminRes.status).toBe(200);

    const subStaffRes = await worker.fetch(
      new Request('https://pay.example.com/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Staff-Token': 'stf_push_scope_token' },
        body: JSON.stringify({
          endpoint: staffEndpoint,
          keys: { p256dh: staffPubB64, auth: b64UrlEncode(staffAuth) },
        }),
      }),
      env,
    );
    expect(subStaffRes.status).toBe(200);

    // 6. Intercept Push requests and verify real RFC 8291 decryption + zero balance leakage
    const capturedPushes: Array<{ url: string; authHeader: string; encoding: string; body: Uint8Array }> = [];
    let staffShouldReturn410 = false;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl === adminEndpoint || targetUrl === staffEndpoint) {
        const hdrs = new Headers(init?.headers);
        const bodyBuf =
          init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : ArrayBuffer.isView(init?.body)
              ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
              : new Uint8Array();
        capturedPushes.push({
          url: targetUrl,
          authHeader: hdrs.get('authorization') || '',
          encoding: hdrs.get('content-encoding') || '',
          body: bodyBuf,
        });
        if (targetUrl === staffEndpoint && staffShouldReturn410) {
          return new Response('Gone', { status: 410 });
        }
        return new Response(null, { status: 201 });
      }
      return origFetch(input, init);
    });

    // Ingest TPB credit -> BOTH Admin & Staff receive Push, NO balance_after leaked
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'PUSH_TPB_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 180000,
          accumulated: 99000000,
          content: 'DH505 khach chuyen tien',
        }),
      }),
      env,
    );

    expect(capturedPushes.filter((p) => p.url === adminEndpoint)).toHaveLength(1);
    expect(capturedPushes.filter((p) => p.url === staffEndpoint)).toHaveLength(1);

    const adminPush = capturedPushes.find((p) => p.url === adminEndpoint)!;
    expect(adminPush.authHeader).toMatch(/^vapid t=[^.]+\.[^.]+\.[^,]+, k=/);
    expect(adminPush.encoding).toBe('aes128gcm');
    const decryptedAdmin = await decryptWebPushAes128Gcm(adminPush.body, adminUaKeys, adminAuth);
    expect(decryptedAdmin).not.toContain('99000000');
    expect(decryptedAdmin).not.toContain('balance_after');
    const adminPayloadJson = JSON.parse(decryptedAdmin) as { title: string; body: string; url: string };
    expect(adminPayloadJson.title).toContain('180.000');
    expect(adminPayloadJson.body).toContain('DH505');

    const staffPush = capturedPushes.find((p) => p.url === staffEndpoint)!;
    const decryptedStaff = await decryptWebPushAes128Gcm(staffPush.body, staffUaKeys, staffAuth);
    expect(decryptedStaff).not.toContain('99000000');
    const staffPayloadJson = JSON.parse(decryptedStaff) as { url: string };
    expect(staffPayloadJson.url).toContain('/staff/');

    // Ingest VCB credit -> ONLY Admin receives Push (Staff is restricted to TPB)
    capturedPushes.length = 0;
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'PUSH_VCB_2',
          gateway: 'Vietcombank',
          accountNumber: '0071001234567',
          transferType: 'in',
          transferAmount: 250000,
          content: 'DH506',
        }),
      }),
      env,
    );
    expect(capturedPushes.map((p) => p.url)).toEqual([adminEndpoint]);

    // Ingest TPB debit -> ONLY Admin receives Push (Staff never gets debits)
    capturedPushes.length = 0;
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'PUSH_TPB_DEBIT',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'out',
          transferAmount: 50000,
          content: 'Rut tien',
        }),
      }),
      env,
    );
    expect(capturedPushes.map((p) => p.url)).toEqual([adminEndpoint]);

    // 7. 410 Gone auto-prunes dead subscription
    staffShouldReturn410 = true;
    capturedPushes.length = 0;
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'PUSH_TPB_410',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 30000,
          content: 'DH507',
        }),
      }),
      env,
    );
    const staffCountAfter410 = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM push_subscriptions WHERE role = 'staff'")
      .first<{ cnt: number }>();
    expect(staffCountAfter410?.cnt).toBe(0);

    // 8. Re-subscribe Staff -> rotating staff_token clears Staff subscriptions
    await worker.fetch(
      new Request('https://pay.example.com/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Staff-Token': 'stf_push_scope_token' },
        body: JSON.stringify({
          endpoint: staffEndpoint,
          keys: { p256dh: staffPubB64, auth: b64UrlEncode(staffAuth) },
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('https://pay.example.com/api/settings/rotate-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ target: 'staff_token' }),
      }),
      env,
    );
    const staffCountAfterRotate = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM push_subscriptions WHERE role = 'staff'")
      .first<{ cnt: number }>();
    expect(staffCountAfterRotate?.cnt).toBe(0);

    // 9. Admin logout clears Admin session subscription
    await worker.fetch(
      new Request('https://pay.example.com/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const adminCountAfterLogout = await env.DB
      .prepare("SELECT COUNT(*) as cnt FROM push_subscriptions WHERE role = 'admin'")
      .first<{ cnt: number }>();
    expect(adminCountAfterLogout?.cnt).toBe(0);
  });

  it('uses RealtimeHub DO Alarms for 5s webhook retry & payment link expiry, and isolates /api/public/pay/:slug/ws', async () => {
    // 1. Build real RealtimeHub with in-memory SQLite DO state + tag/alarm tracking
    const socketsByTag = new Map<string, Set<WebSocket>>();
    const allSockets: Array<{ ws: WebSocket; tags: string[]; attachment: unknown; sent: string[] }> = [];
    let scheduledAlarmMs: number | null = null;

    // Minimal WebSocketPair polyfill for Vitest Node runtime
    if (typeof (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair === 'undefined') {
      (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = class {
        0: Record<string, unknown>;
        1: Record<string, unknown>;
        constructor() {
          const entry = { sent: [] as string[] };
          this[0] = { _client: true, sent: entry.sent };
          this[1] = {
            _attachment: null as unknown,
            send: (msg: string) => entry.sent.push(msg),
            close: () => {},
            serializeAttachment(v: unknown) {
              this._attachment = v;
            },
            deserializeAttachment() {
              return this._attachment;
            },
          };
        }
      };
    }

    const doState = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => {
        void fn();
      },
      storage: {
        sql: { exec: () => ({ toArray: () => [] }) },
        getAlarm: async () => scheduledAlarmMs,
        setAlarm: async (ms: number | Date) => {
          scheduledAlarmMs = ms instanceof Date ? ms.getTime() : ms;
        },
        deleteAlarm: async () => {
          scheduledAlarmMs = null;
        },
      },
      acceptWebSocket: (ws: WebSocket, tags: string[] = []) => {
        const sentRef = (ws as unknown as { send: (m: string) => void });
        const sentList: string[] = [];
        const origSend = sentRef.send.bind(ws);
        sentRef.send = (m: string) => {
          sentList.push(m);
          origSend(m);
        };
        allSockets.push({ ws, tags, attachment: null, sent: sentList });
        for (const t of tags) {
          if (!socketsByTag.has(t)) socketsByTag.set(t, new Set());
          socketsByTag.get(t)!.add(ws);
        }
      },
      getWebSockets: (tag?: string) => {
        if (!tag) return allSockets.map((s) => s.ws);
        return Array.from(socketsByTag.get(tag) || []);
      },
      getTags: (ws: WebSocket) => allSockets.find((s) => s.ws === ws)?.tags || [],
    } as unknown as DurableObjectState;

    const doEnv: Env = {
      ...env,
      ALLOW_LOCAL_WEBHOOKS: 'true',
    };
    const hub = new RealtimeHub(doState, doEnv);
    doEnv.REALTIME_HUB = {
      getByName: () => hub,
    } as unknown as Env['REALTIME_HUB'];

    // Re-login on doEnv or reuse sessionCookie (same DB & SECRET)
    // 2. Webhook fails once -> next_attempt_at ~ 5s, DO alarm scheduled, alarm() retries to success
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Retry Fast',
          url: 'https://hooks.example.com/fast-retry',
          payload_format: 'sepay',
          filter_type: 'credit',
        }),
      }),
      doEnv,
    );

    let webhookShouldPass = false;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl === 'https://hooks.example.com/fast-retry') {
        return webhookShouldPass
          ? new Response(JSON.stringify({ success: true }), { status: 200 })
          : new Response('Down', { status: 502 });
      }
      return origFetch(input, init);
    });

    const beforeIngestMs = Date.now();
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'ALARM_WH_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 100000,
          content: 'DH_ALARM_1',
        }),
      }),
      doEnv,
    );

    const delivery = await doEnv.DB
      .prepare('SELECT id, status, attempt_number, next_attempt_at FROM webhook_deliveries LIMIT 1')
      .first<{ id: number; status: string; attempt_number: number; next_attempt_at: string }>();
    expect(delivery?.status).toBe('pending');
    expect(delivery?.attempt_number).toBe(1);
    const delayMs = Date.parse(delivery!.next_attempt_at) - beforeIngestMs;
    expect(delayMs).toBeGreaterThanOrEqual(2000);
    expect(delayMs).toBeLessThan(15_000); // 5s retry, NOT 60s
    expect(scheduledAlarmMs).not.toBeNull();

    webhookShouldPass = true;
    await doEnv.DB
      .prepare("UPDATE webhook_deliveries SET next_attempt_at = '2020-01-01T00:00:00Z' WHERE id = ?")
      .bind(delivery!.id)
      .run();
    await hub.alarm();

    const retried = await doEnv.DB
      .prepare('SELECT status, attempt_number FROM webhook_deliveries WHERE id = ?')
      .bind(delivery!.id)
      .first<{ status: string; attempt_number: number }>();
    expect(retried?.status).toBe('success');
    expect(retried?.attempt_number).toBe(2);

    // 3. Scoped Checkout WebSocket (/api/public/pay/:slug/ws)
    await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          is_default: true,
        }),
      }),
      doEnv,
    );

    const linkARes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          title: 'Link A',
          order_code: 'SCOPEDA1',
          expected_amount: 50000,
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          expires_in_minutes: 1,
        }),
      }),
      doEnv,
    );
    const linkA = ((await linkARes.json()) as { data: { id: number; slug: string } }).data;

    const linkBRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          title: 'Link B',
          order_code: 'SCOPEDB2',
          expected_amount: 75000,
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          expires_in_minutes: 10,
        }),
      }),
      doEnv,
    );
    const linkB = ((await linkBRes.json()) as { data: { id: number; slug: string } }).data;

    // 404 for unknown slug, 403 for cross-origin
    const missingWs = await worker.fetch(
      new Request('http://localhost/api/public/pay/nonexistent99/ws', { headers: { Upgrade: 'websocket' } }),
      doEnv,
    );
    expect(missingWs.status).toBe(404);

    const evilWs = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${linkA.slug}/ws`, {
        headers: { Upgrade: 'websocket', Origin: 'https://evil.example' },
      }),
      doEnv,
    );
    expect(evilWs.status).toBe(403);

    // Connect checkout sockets for A and B directly via worker -> hub
    // Note: in Node Fetch Response(null, { status: 101 }) throws RangeError if status 101 isn't mocked,
    // so test hub.fetch directly or stub Response 101? Let's call worker.fetch and verify if Node allows 101,
    // wait: in Node 22 undici Response forbids status 101! Let's check or test hub routing cleanly.
    const wsResA = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${linkA.slug}/ws`, {
        headers: { Upgrade: 'websocket', Origin: 'http://localhost' },
      }),
      doEnv,
    );
    expect(wsResA.status).toBe(101);
    const wsResB = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${linkB.slug}/ws`, {
        headers: { Upgrade: 'websocket', Origin: 'http://localhost' },
      }),
      doEnv,
    );
    expect(wsResB.status).toBe(101);

    const sockA = allSockets.find((s) => s.tags.includes(`checkout:${linkA.slug}`))!;
    const sockB = allSockets.find((s) => s.tags.includes(`checkout:${linkB.slug}`))!;
    expect(sockA).toBeDefined();
    expect(sockB).toBeDefined();

    // Welcome payload on checkout socket MUST NOT leak recent transactions or online count
    const welcomeA = JSON.parse(sockA.sent[0]) as { type: string; recent?: unknown; online?: unknown };
    expect(welcomeA.type).toBe('connected');
    expect(welcomeA.recent).toBeUndefined();
    expect(welcomeA.online).toBeUndefined();

    // Unrelated transaction does NOT leak to either checkout socket
    const beforeCountA = sockA.sent.length;
    const beforeCountB = sockB.sent.length;
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'UNRELATED_TX_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 999000,
          content: 'PRIVATE_SHOP_TX',
        }),
      }),
      doEnv,
    );
    expect(sockA.sent).toHaveLength(beforeCountA);
    expect(sockB.sent).toHaveLength(beforeCountB);

    // Matching transaction for Link B -> ONLY sockB receives payment_link.updated (paid)
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'PAY_B_TX_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'in',
          transferAmount: 75000,
          content: 'SCOPEDB2',
        }),
      }),
      doEnv,
    );
    expect(sockA.sent).toHaveLength(beforeCountA);
    expect(sockB.sent.length).toBe(beforeCountB + 1);
    const paidEvtB = JSON.parse(sockB.sent[sockB.sent.length - 1]) as {
      type: string;
      payment_link: { slug: string; status: string; paid_amount: number };
    };
    expect(paidEvtB.type).toBe('payment_link.updated');
    expect(paidEvtB.payment_link.slug).toBe(linkB.slug);
    expect(paidEvtB.payment_link.status).toBe('paid');
    expect(paidEvtB.payment_link.paid_amount).toBe(75000);

    // Force Link A expiry -> hub.alarm() marks expired & notifies ONLY sockA
    await doEnv.DB
      .prepare("UPDATE payment_links SET expires_at = '2020-01-01T00:00:00Z' WHERE id = ?")
      .bind(linkA.id)
      .run();
    const bCountBeforeExpire = sockB.sent.length;
    await hub.alarm();

    const linkAAfter = await doEnv.DB
      .prepare('SELECT status FROM payment_links WHERE id = ?')
      .bind(linkA.id)
      .first<{ status: string }>();
    expect(linkAAfter?.status).toBe('expired');
    expect(sockB.sent).toHaveLength(bCountBeforeExpire);
    const expEvtA = JSON.parse(sockA.sent[sockA.sent.length - 1]) as {
      type: string;
      payment_link: { slug: string; status: string };
    };
    expect(expEvtA.type).toBe('payment_link.updated');
    expect(expEvtA.payment_link.status).toBe('expired');
  });

  it('verifies transfer receipt screenshots & scans menus via Workers AI Vision safely without auto-crediting', async () => {
    // Seed shop bank accounts: TPB (staff-allowed) and VCB (admin-only)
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
          bank_code: 'VCB',
          account_number: '0071001234567',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );

    const staffToken = 'stf_vision_scope_token';
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          staff_viewer_enabled: true,
          staff_viewer_token: staffToken,
          staff_allowed_banks: ['TPB'],
          mcp_allow_write: false,
          mcp_disabled_groups: [],
        }),
      }),
      env,
    );

    // Seed real D1 transactions & a pending payment link
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'VIS_TPB_REAL_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          referenceCode: 'FT901',
          transferType: 'in',
          transferAmount: 125000,
          accumulated: 88000000,
          content: 'DH901 thanh toan',
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 'VIS_VCB_REAL_2',
          gateway: 'Vietcombank',
          accountNumber: '0071001234567',
          referenceCode: 'VCB777',
          transferType: 'in',
          transferAmount: 200000,
          accumulated: 99000000,
          content: 'DH902 tra tien',
        }),
      }),
      env,
    );

    const createPendingRes = await worker.fetch(
      new Request('https://pay.example.com/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          title: 'Don cho kiem tra anh',
          expected_amount: 340000,
          order_code: 'DH999',
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );
    expect([200, 201]).toContain(createPendingRes.status);
    const pendingLink = ((await createPendingRes.json()) as { data: { id: number } }).data;

    // Minimal valid PNG header bytes + IEND
    const minPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    ]);
    let pngBin = '';
    for (let i = 0; i < minPng.length; i++) pngBin += String.fromCharCode(minPng[i]);
    const validPngDataUrl = `data:image/png;base64,${btoa(pngBin)}`;

    const aiMock = vi.fn();
    env.AI = { run: aiMock } as unknown as Env['AI'];

    // 1. Validation: spoofed MIME / HTML disguised as PNG -> 400
    const spoofedHtml = btoa('<html><script>alert(1)</script></html>');
    const spoofRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: `data:image/png;base64,${spoofedHtml}` }),
      }),
      env,
    );
    expect(spoofRes.status).toBe(400);
    expect(aiMock).not.toHaveBeenCalled();

    // Oversized image (> 1.5MB decoded PNG bytes) -> 413 or 400
    const oversized = new Uint8Array(1_600_000);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let bigBin = '';
    for (let i = 0; i < oversized.length; i += 0x8000) {
      bigBin += String.fromCharCode(...oversized.subarray(i, i + 0x8000));
    }
    const oversizedRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: `data:image/png;base64,${btoa(bigBin)}` }),
      }),
      env,
    );
    expect([400, 413]).toContain(oversizedRes.status);
    expect(aiMock).not.toHaveBeenCalled();

    // 2A. matched_ledger (Admin + Staff, no balance_after / raw_data leaked)
    aiMock.mockResolvedValue({
      response: JSON.stringify({
        amount: 125000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'DH901 thanh toan',
        reference_code: 'FT901',
        transfer_time: '2026-12-05 10:00:00',
        confidence: 0.96,
      }),
    });

    const adminMatchRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          image_data_url: validPngDataUrl,
          expected_order_code: 'DH901',
          expected_amount: 125000,
        }),
      }),
      env,
    );
    expect(adminMatchRes.status).toBe(200);
    const adminMatchRaw = await adminMatchRes.text();
    expect(adminMatchRaw).not.toContain('88000000');
    expect(adminMatchRaw).not.toContain('balance_after');
    expect(adminMatchRaw).not.toContain('raw_data');
    const adminMatchJson = JSON.parse(adminMatchRaw) as {
      data: {
        verdict: string;
        advisory_only: boolean;
        auto_credited: boolean;
        matched_transaction: { amount: number; order_id: string | null } | null;
      };
    };
    expect(adminMatchJson.data.verdict).toBe('matched_ledger');
    expect(adminMatchJson.data.advisory_only).toBe(true);
    expect(adminMatchJson.data.auto_credited).toBe(false);
    expect(adminMatchJson.data.matched_transaction?.amount).toBe(125000);

    const staffMatchRes = await worker.fetch(
      new Request('https://pay.example.com/api/staff/verify-receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ image_data_url: validPngDataUrl }),
      }),
      env,
    );
    expect(staffMatchRes.status).toBe(200);
    const staffMatchRaw = await staffMatchRes.text();
    expect(staffMatchRaw).not.toContain('88000000');
    expect(staffMatchRaw).not.toContain('balance_after');
    expect(staffMatchRaw).not.toContain('raw_data');
    expect(JSON.parse(staffMatchRaw).data.verdict).toBe('matched_ledger');

    // 2B. pending_unverified -> ZERO auto-credit to transactions or payment_links
    const txCountBefore = (
      await env.DB.prepare('SELECT COUNT(*) as cnt FROM transactions').first<{ cnt: number }>()
    )?.cnt;
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 340000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'DH999 chua ve',
        reference_code: 'FT99999',
        transfer_time: '2026-12-05 10:05:00',
        confidence: 0.91,
      }),
    });

    const pendingRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          image_data_url: validPngDataUrl,
          expected_order_code: 'DH999',
          expected_amount: 340000,
        }),
      }),
      env,
    );
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as {
      data: {
        verdict: string;
        auto_credited: boolean;
        matched_account: { bank_code: string } | null;
        matched_transaction: unknown;
        warnings: string[];
      };
    };
    expect(pendingJson.data.verdict).toBe('pending_unverified');
    expect(pendingJson.data.auto_credited).toBe(false);
    expect(pendingJson.data.matched_account?.bank_code).toBe('TPB');
    expect(pendingJson.data.matched_transaction).toBeNull();
    expect(pendingJson.data.warnings.length).toBeGreaterThan(0);

    const txCountAfter = (
      await env.DB.prepare('SELECT COUNT(*) as cnt FROM transactions').first<{ cnt: number }>()
    )?.cnt;
    expect(txCountAfter).toBe(txCountBefore);
    const pendingLinkAfter = await env.DB
      .prepare('SELECT status, paid_amount FROM payment_links WHERE id = ?')
      .bind(pendingLink.id)
      .first<{ status: string; paid_amount: number }>();
    expect(pendingLinkAfter?.status).toBe('pending');
    expect(pendingLinkAfter?.paid_amount).toBe(0);

    // 2C. account_mismatch (foreign bank/account) + Staff bank scope isolation (VCB disallowed for TPB staff)
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 125000,
        bank_code: 'MB',
        recipient_account: '999988887777',
        transfer_content: 'DH901',
        confidence: 0.95,
      }),
    });
    const mismatchRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: validPngDataUrl }),
      }),
      env,
    );
    expect(mismatchRes.status).toBe(200);
    expect(((await mismatchRes.json()) as { data: { verdict: string } }).data.verdict).toBe('account_mismatch');

    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 200000,
        bank_code: 'VCB',
        recipient_account: '0071001234567',
        transfer_content: 'DH902 tra tien',
        reference_code: 'VCB777',
        confidence: 0.95,
      }),
    });
    const staffOutOfScopeRes = await worker.fetch(
      new Request('https://pay.example.com/api/staff/verify-receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ image_data_url: validPngDataUrl }),
      }),
      env,
    );
    expect(staffOutOfScopeRes.status).toBe(200);
    const staffOutJson = (await staffOutOfScopeRes.json()) as {
      data: { verdict: string; matched_account: unknown; matched_transaction: unknown };
    };
    expect(staffOutJson.data.verdict).toBe('account_mismatch');
    expect(staffOutJson.data.matched_account).toBeNull();
    expect(staffOutJson.data.matched_transaction).toBeNull();

    // 3. scan-menu normalizes VND & returns lines_text without mutating D1 settings
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        items: [
          { name: 'Cà phê sữa đá', price: '29k', category: 'Cà phê' },
          { name: 'Trà đào cam sả', price: 35000, category: 'Trà' },
        ],
      }),
    });
    const scanRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/scan-menu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: validPngDataUrl }),
      }),
      env,
    );
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      data: { items: Array<{ name: string; price: number }>; lines_text: string };
    };
    expect(scanJson.data.items).toHaveLength(2);
    expect(scanJson.data.items[0].price).toBe(29000);
    expect(scanJson.data.items[1].price).toBe(35000);
    expect(scanJson.data.lines_text).toContain('Cà phê sữa đá - 29000');

    const settingsRow = await env.DB
      .prepare("SELECT value FROM settings WHERE key = 'catalog_preset_items'")
      .first<{ value: string }>();
    expect(settingsRow).toBeNull();

    // 4. MCP tool verify_transfer_receipt works even when mcp_allow_write = false (readOnlyHint: true)
    const settingsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const mcpKey = ((await settingsRes.json()) as { data: { mcp_api_key: string } }).data.mcp_api_key;
    aiMock.mockResolvedValueOnce({
      response: JSON.stringify({
        amount: 125000,
        bank_code: 'TPB',
        recipient_account: '69238686888',
        transfer_content: 'DH901 thanh toan',
        reference_code: 'FT901',
        confidence: 0.98,
      }),
    });
    const mcpRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mcpKey}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'verify_transfer_receipt',
            arguments: { image_data_url: validPngDataUrl, expected_order_code: 'DH901' },
          },
        }),
      }),
      env,
    );
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      result: { isError?: boolean; structuredContent?: { verdict: string; auto_credited: boolean } };
    };
    expect(mcpJson.result.isError).not.toBe(true);
    expect(mcpJson.result.structuredContent?.verdict).toBe('matched_ledger');
    expect(mcpJson.result.structuredContent?.auto_credited).toBe(false);
  });
});
