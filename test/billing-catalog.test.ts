import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import {
  buildCatalogAiPrompts,
  CATALOG_MAPPING_PRESETS,
  formatBillCode,
  inspectCatalogPayload,
  normalizeCatalogPayload,
  parseCatalogPrice,
  parseQuickMenuLines,
  readByDotPath,
  sanitizeDotPath,
} from '../src/shared/catalog';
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

describe('Billing Default Code & Product Catalog API', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'StrongAdminPass!2026',
      INGEST_SECRET: 'pp_live_test_ingest_key_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal Catalog Suite',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes WooCommerce/custom JSON catalog payloads, prices, quick lines, and formatted bill codes', () => {
    expect(parseCatalogPrice('35000.00')).toBe(35_000);
    expect(parseCatalogPrice('125.000 đ')).toBe(125_000);
    expect(parseCatalogPrice('1,500,000')).toBe(1_500_000);

    const normalized = normalizeCatalogPayload({
      products: [
        { title: 'Cà phê muối', regular_price: '35000.00', sku: 'CF01', category: 'Đồ uống' },
        { ten_mon: 'Trà đào cam sả', gia: '40.000 đ', ma: 'TD02' },
        { title: '   ' }, // skipped
      ],
    });
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({ name: 'Cà phê muối', price: 35_000, sku: 'CF01' });
    expect(normalized[1]).toMatchObject({ name: 'Trà đào cam sả', price: 40_000, sku: 'TD02' });

    const quick = parseQuickMenuLines('Cà phê sữa đá - 29k\nCombo cắt gội | 150.000\nDịch vụ VIP: 1.5tr');
    expect(quick.map((i) => [i.name, i.price])).toEqual([
      ['Cà phê sữa đá', 29_000],
      ['Combo cắt gội', 150_000],
      ['Dịch vụ VIP', 1_500_000],
    ]);

    expect(formatBillCode('cafe', 'counter', 7)).toBe('CAFE0007');
    expect(formatBillCode('hd', 'date_random', 1, new Date('2026-12-04T05:00:00.000Z'))).toMatch(/^HD0412\d{3}$/);
    expect(formatBillCode('bill', 'random', 1)).toMatch(/^BILL\d{5}$/);
  });

  it('persists bill code defaults in settings and auto-includes bill_prefix in order_prefixes', async () => {
    const putRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          bill_prefix: 'cafe',
          bill_seq_mode: 'counter',
          bill_next_seq: 18,
          catalog_preset_items: [{ name: 'Bạc xỉu', price: 32000 }],
        }),
      }),
      env,
    );
    expect(putRes.status).toBe(200);
    const { data: saved } = (await putRes.json()) as {
      data: {
        bill_prefix: string;
        bill_seq_mode: string;
        bill_next_seq: number;
        order_prefixes: string[];
        catalog_preset_items: Array<{ name: string; price: number }>;
      };
    };
    expect(saved.bill_prefix).toBe('CAFE');
    expect(saved.bill_seq_mode).toBe('counter');
    expect(saved.bill_next_seq).toBe(18);
    expect(saved.order_prefixes).toContain('CAFE');
    expect(saved.catalog_preset_items).toHaveLength(1);
  });

  it('fetches & merges remote catalog API items securely and rejects SSRF private URLs', async () => {
    // 1. Deny loopback/SSRF URL in settings and test endpoint
    const ssrfRes = await worker.fetch(
      new Request('http://localhost/api/catalog/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ url: 'http://127.0.0.1:9000/products.json' }),
      }),
      env,
    );
    expect(ssrfRes.status).toBe(400);

    // 2. Allow HTTPS public API + merge with preset items
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://pos.example.com/api/products') {
        expect((init?.headers as Record<string, string>)['X-Api-Key']).toBe('pos_token_123');
        return new Response(
          JSON.stringify({
            items: [
              { name: 'Trà sữa trân châu', price: '45.000', sku: 'TS01' },
              { name: 'Bánh ngọt', price: 25000 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return origFetch(input, init);
    });

    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          catalog_api_url: 'https://pos.example.com/api/products',
          catalog_api_key: 'pos_token_123',
          catalog_preset_items: [{ name: 'Nước suối', price: 10000 }],
        }),
      }),
      env,
    );

    const catRes = await worker.fetch(
      new Request('http://localhost/api/catalog/items', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(catRes.status).toBe(200);
    const { data } = (await catRes.json()) as {
      data: {
        items: Array<{ name: string; price: number }>;
        remote_count: number;
        preset_count: number;
        api_configured: boolean;
        source_error: string | null;
      };
    };
    expect(data.api_configured).toBe(true);
    expect(data.source_error).toBeNull();
    expect(data.preset_count).toBe(1);
    expect(data.remote_count).toBe(2);
    expect(data.items.map((i) => i.name)).toEqual(['Nước suối', 'Trà sữa trân châu', 'Bánh ngọt']);
  });

  it('supports dot-path & array-index CatalogFieldMapping, price_multiplier, schema inspection, and prototype-pollution guards', () => {
    expect(sanitizeDotPath('__proto__.polluted')).toBe('');
    expect(sanitizeDotPath('constructor.prototype.x')).toBe('');
    expect(sanitizeDotPath('variants[0].price')).toBe('variants.0.price');

    const obj = { nested: { label: 'OK' } };
    expect(readByDotPath(obj, 'nested.label')).toBe('OK');
    expect(readByDotPath(obj, 'toString')).toBeUndefined();
    expect(readByDotPath(obj, '__proto__')).toBeUndefined();

    // Shopify preset with variants.0.price + product_type
    const shopifyPayload = {
      products: [
        {
          id: 101,
          title: 'Áo thun Cotton',
          product_type: 'Thời trang',
          variants: [{ price: '199000.00', sku: 'AT-01' }],
        },
      ],
    };
    const shopifyReport = inspectCatalogPayload(shopifyPayload, CATALOG_MAPPING_PRESETS.shopify);
    expect(shopifyReport.detected_array_paths).toContain('products');
    expect(shopifyReport.sample_keys).toContain('variants.0.price');
    expect(shopifyReport.items).toHaveLength(1);
    expect(shopifyReport.items[0]).toMatchObject({
      name: 'Áo thun Cotton',
      price: 199_000,
      sku: 'AT-01',
      category: 'Thời trang',
    });

    // Airtable / Vietnamese custom mapping + price_multiplier = 1000 (decimal & integer)
    const airtablePayload = {
      records: [
        { id: 'rec1', fields: { 'Tên món': 'Bạc xỉu', 'Giá': 32, 'ĐVT': 'Ly' } },
        { id: 'rec2', fields: { 'Tên món': 'Cà phê muối', 'Giá': '29.5', 'ĐVT': 'Ly' } },
      ],
    };
    const customNorm = normalizeCatalogPayload(airtablePayload, {
      preset: 'custom',
      items_path: 'records',
      name_path: 'fields.Tên món',
      price_path: 'fields.Giá',
      unit_path: 'fields.ĐVT',
      price_multiplier: 1000,
    });
    expect(customNorm).toHaveLength(2);
    expect(customNorm[0]).toMatchObject({ name: 'Bạc xỉu', price: 32_000, unit: 'Ly' });
    expect(customNorm[1]).toMatchObject({ name: 'Cà phê muối', price: 29_500, unit: 'Ly' });

    const prompts = buildCatalogAiPrompts('https://pay.shop.vn');
    expect(prompts).toHaveLength(3);
    expect(prompts[1].script).toContain('ContentService.MimeType.JSON');
    expect(prompts[2].prompt).toContain('https://pay.shop.vn/api/mcp');
  });

  it('follows safe 302 Google Apps Script redirects (stripping cross-origin auth), blocks SSRF redirect hops, and inspects raw_json', async () => {
    // 1. Test raw_json inspection + custom mapping via /api/catalog/test
    const rawRes = await worker.fetch(
      new Request('http://localhost/api/catalog/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          raw_json: JSON.stringify({
            bang_gia: [
              { TenDichVu: 'Gội đầu dưỡng sinh', DonGia: 89, DonVi: 'Lượt' },
            ],
          }),
          mapping: {
            preset: 'custom',
            items_path: 'bang_gia',
            name_path: 'TenDichVu',
            price_path: 'DonGia',
            unit_path: 'DonVi',
            price_multiplier: 1000,
          },
        }),
      }),
      env,
    );
    expect(rawRes.status).toBe(200);
    const rawJsonBody = (await rawRes.json()) as {
      data: {
        count: number;
        detected_array_paths: string[];
        sample_keys: string[];
        raw_sample: Array<Record<string, unknown>>;
        items: Array<{ name: string; price: number; unit?: string }>;
      };
    };
    expect(rawJsonBody.data.count).toBe(1);
    expect(rawJsonBody.data.detected_array_paths).toEqual(['bang_gia']);
    expect(rawJsonBody.data.sample_keys).toEqual(['TenDichVu', 'DonGia', 'DonVi']);
    expect(rawJsonBody.data.raw_sample).toHaveLength(1);
    expect(rawJsonBody.data.items[0]).toMatchObject({ name: 'Gội đầu dưỡng sinh', price: 89_000, unit: 'Lượt' });

    // 2. Follow 302 redirect (Google Apps Script -> googleusercontent.com) & strip cross-origin credentials
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers || {}) as Record<string, string>;
      if (url === 'https://script.google.com/macros/s/demo/exec') {
        expect(headers['X-Api-Key']).toBe('secret-gas-key');
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://script.googleusercontent.com/macros/echo?user_content_key=abc' },
        });
      }
      if (url === 'https://script.googleusercontent.com/macros/echo?user_content_key=abc') {
        expect(headers.Authorization).toBeUndefined();
        expect(headers['X-Api-Key']).toBeUndefined();
        return new Response(JSON.stringify([{ TenMon: 'Trà tắc', Gia: 15 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://evil.example/menu.json') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1:8080/internal-admin' },
        });
      }
      return origFetch(input, init);
    });

    const putSettingsRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          catalog_api_url: 'https://script.google.com/macros/s/demo/exec',
          catalog_api_key: 'secret-gas-key',
          catalog_mapping: {
            preset: 'sheets',
            items_path: '',
            name_path: 'TenMon',
            price_path: 'Gia',
            price_multiplier: 1000,
          },
        }),
      }),
      env,
    );
    expect(putSettingsRes.status).toBe(200);

    const itemsRes = await worker.fetch(
      new Request('http://localhost/api/catalog/items', { headers: { Cookie: sessionCookie } }),
      env,
    );
    expect(itemsRes.status).toBe(200);
    const itemsData = (await itemsRes.json()) as {
      data: { items: Array<{ name: string; price: number }>; source_error: string | null };
    };
    expect(itemsData.data.source_error).toBeNull();
    expect(itemsData.data.items).toEqual([expect.objectContaining({ name: 'Trà tắc', price: 15_000 })]);

    // 3. SSRF block on malicious 302 redirect to loopback IP
    const evilRedirectRes = await worker.fetch(
      new Request('http://localhost/api/catalog/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ url: 'https://evil.example/menu.json' }),
      }),
      env,
    );
    expect(evilRedirectRes.status).toBe(400);
  });
});
