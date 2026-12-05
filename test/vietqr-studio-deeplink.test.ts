import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import {
  BANK_APP_DEEPLINKS,
  buildAndroidIntentUri,
  buildIosLaunchUri,
  findBankDeeplink,
  getOrderedBankDeeplinks,
} from '../src/shared/deeplinks';
import {
  buildDefaultHalftoneArtGrid,
  CANONICAL_HALFTONE_GRID_W,
  clampDarkRgb,
  isProtectedQrModule,
  packDarkBits,
  unpackDarkBits,
} from '../src/shared/halftone';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginCookie(env: Env): Promise<string> {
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

describe('Vietnamese Bank Deeplinks, Halftone Core & /img Studio Routes', () => {
  let env: Env;
  let adminCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Cafe',
    };
    adminCookie = await loginCookie(env);
  });

  it('provides 33+ native Vietnamese bank app deeplinks & builds valid Android/iOS URIs', () => {
    expect(BANK_APP_DEEPLINKS.length).toBeGreaterThanOrEqual(33);

    const mb = findBankDeeplink('mb');
    expect(mb?.autofill).toBe(true);
    expect(buildIosLaunchUri(mb!)).toBe('mbbank://');
    expect(buildAndroidIntentUri(mb!, 'https://pay.example.com/pay/abc123')).toContain(
      'package=com.mbmobile;S.browser_fallback_url=',
    );

    const ordered = getOrderedBankDeeplinks(['timo', 'VCB']);
    expect(ordered[0].appId).toBe('timo');
    expect(ordered[1].appId).toBe('vcb');
    expect(ordered.length).toBe(BANK_APP_DEEPLINKS.length);
  });

  it('preserves Halftone luminance ceiling (Y <= 120), finder protection, and bitpack roundtrip', () => {
    const brightClamped = clampDarkRgb([240, 230, 120]);
    const y = 0.299 * brightClamped[0] + 0.587 * brightClamped[1] + 0.114 * brightClamped[2];
    expect(y).toBeLessThanOrEqual(121);

    // Top-left 8x8 finder + bottom-left dark module are protected
    expect(isProtectedQrModule(0, 0, 29)).toBe(true);
    expect(isProtectedQrModule(28, 0, 29)).toBe(true);
    expect(isProtectedQrModule(0, 28, 29)).toBe(true);
    expect(isProtectedQrModule(8, 21, 29)).toBe(true);

    const bits = buildDefaultHalftoneArtGrid(CANONICAL_HALFTONE_GRID_W);
    expect(bits).toHaveLength(CANONICAL_HALFTONE_GRID_W * CANONICAL_HALFTONE_GRID_W);
    const packed = packDarkBits(bits);
    const unpacked = unpackDarkBits(packed, bits.length);
    expect(unpacked).toEqual(bits);
  });

  it('enforces shop bank_accounts allowlist on public /img PNG and keeps /api/qr/img as SVG', async () => {
    // 1. Register shop account
    const addAcc = await worker.fetch(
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
    expect(addAcc.status).toBe(201);

    // 2. Public caller requesting an unregistered external account -> 403
    const forbiddenRes = await worker.fetch(
      new Request('http://localhost/img?bank=VCB&acc=999988887777&amount=50000'),
      env,
    );
    expect(forbiddenRes.status).toBe(403);

    // 3. Public caller omitting acc uses shop's default account -> 200 PNG
    for (const tpl of ['sepay', 'standee', 'compact', 'qronly', 'halftone'] as const) {
      const pngRes = await worker.fetch(
        new Request(`http://localhost/img?template=${tpl}&amount=120000&des=HD001&badge=PAY`),
        env,
      );
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toBe('image/png');
      const buf = new Uint8Array(await pngRes.arrayBuffer());
      // Valid PNG signature: 137 80 78 71
      expect(Array.from(buf.slice(0, 4))).toEqual([137, 80, 78, 71]);
    }

    // 4. Existing SVG endpoint stays SVG
    const svgRes = await worker.fetch(
      new Request('http://localhost/api/qr/img?bank=TPB&acc=69238686888&amount=50000'),
      env,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');

    // 5. Public bank directory endpoint
    const banksRes = await worker.fetch(new Request('http://localhost/api/banks'), env);
    expect(banksRes.status).toBe(200);
    const banksJson = (await banksRes.json()) as { total_deeplinks: number };
    expect(banksJson.total_deeplinks).toBeGreaterThanOrEqual(33);
  });

  it('persists itemized order breakdown & halftone presets for Admin and exposes items on /api/public/pay/:slug', async () => {
    const createRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          title: 'Bàn 05 · Cà phê sữa + Bánh mì',
          order_code: 'HD9988',
          customer_name: 'Anh Minh',
          expected_amount: 85000,
          discount: 10000,
          items: [
            { name: 'Cà phê sữa đá', qty: 2, price: 30000 },
            { name: 'Bánh mì pate', qty: 1, price: 35000 },
          ],
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { slug: string } };

    const pubRes = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${created.data.slug}`),
      env,
    );
    expect(pubRes.status).toBe(200);
    const pubJson = (await pubRes.json()) as {
      data: {
        order_code: string;
        discount: number;
        items: Array<{ name: string; qty: number; price: number }>;
      };
    };
    expect(pubJson.data.order_code).toBe('HD9988');
    expect(pubJson.data.discount).toBe(10000);
    expect(pubJson.data.items).toHaveLength(2);
    expect(pubJson.data.items[0].name).toBe('Cà phê sữa đá');

    // Save & delete halftone preset
    const bits = packDarkBits(buildDefaultHalftoneArtGrid(63));
    const savePreset = await worker.fetch(
      new Request('http://localhost/api/halftone/preset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          preset_id: 'shop-art-1',
          name: 'Shop Art 1',
          grid_w: 63,
          dither: 'floyd',
          contrast: 1.3,
          brightness: 0,
          color_mode: 'bank',
          fg: '#0f172a',
          bg: '#ffffff',
          bits_pack: bits,
        }),
      }),
      env,
    );
    expect(savePreset.status).toBe(200);
    const presetPng = await worker.fetch(
      new Request('http://localhost/img?bank=TPB&acc=69238686888&template=halftone&preset=shop-art-1', {
        headers: { Cookie: adminCookie },
      }),
      env,
    );
    expect(presetPng.status).toBe(200);
    expect(presetPng.headers.get('content-type')).toBe('image/png');
  });
});
