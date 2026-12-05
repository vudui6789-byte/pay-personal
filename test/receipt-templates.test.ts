import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import {
  DEFAULT_RECEIPT_STYLE,
  RECEIPT_TEMPLATE_IDS,
  sanitizeReceiptLogoDataUrl,
  sanitizeReceiptStyle,
} from '../src/shared/catalog';
import { PRESET_LOGO_EMBLEMS, RECEIPT_TEMPLATES } from '../src/client/receipt-templates';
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
  if (res.status !== 200) throw new Error(`Login failed with status ${res.status}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

describe('Receipt 10-Template Studio, Custom Style & Logo API', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'StrongAdminPass!2026',
      INGEST_SECRET: 'pp_live_test_ingest_key_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Receipt Studio Suite',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('provides 10 distinct receipt templates and 10 built-in shop emblem presets', () => {
    expect(RECEIPT_TEMPLATE_IDS).toHaveLength(10);
    expect(RECEIPT_TEMPLATES).toHaveLength(10);
    expect(new Set(RECEIPT_TEMPLATES.map((t) => t.id)).size).toBe(10);
    expect(new Set(RECEIPT_TEMPLATES.map((t) => t.shapeLabel)).size).toBe(10);
    expect(PRESET_LOGO_EMBLEMS).toHaveLength(10);
  });

  it('sanitizes custom receipt styles and strictly restricts logo data URLs to safe raster images', () => {
    const clean = sanitizeReceiptStyle({
      template: 'luxury_frame',
      accent_color: '#7C2D12',
      font_style: 'serif',
      header_align: 'left',
      divider_style: 'ornament',
      show_logo: true,
      logo_shape: 'circle',
      logo_size: 200, // clamped to 96
      custom_tagline: '  Tiệm bánh thủ công  ',
      stamp_label: 'đã thanh toán',
    });
    expect(clean).toEqual({
      template: 'luxury_frame',
      accent_color: '#7c2d12',
      font_style: 'serif',
      header_align: 'left',
      divider_style: 'ornament',
      show_logo: true,
      logo_shape: 'circle',
      logo_size: 96,
      custom_tagline: 'Tiệm bánh thủ công',
      stamp_label: 'ĐÃ THANH TOÁN',
    });

    // Fallback on invalid values
    expect(sanitizeReceiptStyle({ template: 'unknown', accent_color: 'red' })).toEqual(DEFAULT_RECEIPT_STYLE);

    const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect(sanitizeReceiptLogoDataUrl(validPng)).toBe(validPng);
    expect(sanitizeReceiptLogoDataUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeReceiptLogoDataUrl('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=')).toBe('');
    expect(sanitizeReceiptLogoDataUrl('data:text/html;base64,PGgxPmg8L2gxPg==')).toBe('');
  });

  it('persists receipt_style & receipt_logo in D1 and enforces SSRF/MIME checks on /api/settings/fetch-logo', async () => {
    const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const saveRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          receipt_logo: validPng,
          receipt_style: {
            template: 'dark_vip',
            accent_color: '#d97706',
            font_style: 'mono',
            logo_shape: 'circle',
            stamp_label: 'KHÁCH VIP',
          },
        }),
      }),
      env,
    );
    expect(saveRes.status).toBe(200);
    const { data: saved } = (await saveRes.json()) as {
      data: {
        receipt_logo: string;
        receipt_style: { template: string; accent_color: string; stamp_label: string };
      };
    };
    expect(saved.receipt_logo).toBe(validPng);
    expect(saved.receipt_style.template).toBe('dark_vip');
    expect(saved.receipt_style.stamp_label).toBe('KHÁCH VIP');

    // Deny: reject XSS SVG data URL on PUT /api/settings
    const badLogoRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ receipt_logo: 'data:image/svg+xml;base64,PHN2Zz4=' }),
      }),
      env,
    );
    expect(badLogoRes.status).toBe(400);

    // Deny: SSRF loopback URL rejected on /api/settings/fetch-logo
    const ssrfRes = await worker.fetch(
      new Request('http://localhost/api/settings/fetch-logo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ url: 'http://127.0.0.1:8080/secret.png' }),
      }),
      env,
    );
    expect(ssrfRes.status).toBe(400);

    // Mock remote fetch: reject SVG/HTML and allow PNG
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://cdn.example.com/evil.svg') {
        return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      if (url === 'https://cdn.example.com/shop-logo.png') {
        return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return origFetch(input, init);
    });

    const badMimeRes = await worker.fetch(
      new Request('http://localhost/api/settings/fetch-logo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ url: 'https://cdn.example.com/evil.svg' }),
      }),
      env,
    );
    expect(badMimeRes.status).toBe(400);

    const okLogoRes = await worker.fetch(
      new Request('http://localhost/api/settings/fetch-logo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ url: 'https://cdn.example.com/shop-logo.png' }),
      }),
      env,
    );
    expect(okLogoRes.status).toBe(200);
    const { data: fetched } = (await okLogoRes.json()) as { data: { data_url: string } };
    expect(fetched.data_url.startsWith('data:image/png;base64,')).toBe(true);
  });
});
