import { normalizeCatalogPayload } from '../shared/catalog';
import type { AppSettings, CatalogFieldMapping, CatalogItem } from '../shared/types';
import { assertAllowedWebhookUrl } from './dispatcher';

const MAX_CATALOG_REDIRECTS = 3;
const MAX_CATALOG_BYTES = 1024 * 1024;

export async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<Uint8Array> {
  const lenHeader = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    throw new Error(tooLargeMessage);
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(tooLargeMessage);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(tooLargeMessage);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Fetches JSON from a remote product/catalog endpoint (including Google Apps Script 302 redirects)
 * while enforcing SSRF checks on the initial URL and every redirect hop.
 */
export async function fetchRemoteCatalogPayload(
  rawUrl: string,
  apiKey: string,
  allowLocal: boolean,
): Promise<unknown> {
  const cleanUrl = rawUrl.trim();
  if (!cleanUrl) throw new Error('Chưa nhập đường dẫn API danh sách sản phẩm');
  assertAllowedWebhookUrl(cleanUrl, allowLocal);

  const initialOrigin = new URL(cleanUrl).origin;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'PayPersonal-Catalog/1.1',
  };
  const key = apiKey.trim();
  if (key) {
    if (/^(Bearer|Basic|Apikey)\s+/i.test(key)) {
      headers.Authorization = key;
    } else {
      headers.Authorization = `Bearer ${key}`;
      headers['X-Api-Key'] = key;
    }
  }

  let currentUrl = cleanUrl;
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_CATALOG_REDIRECTS; hop += 1) {
    res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });

    if (res.status >= 300 && res.status < 400) {
      if (hop === MAX_CATALOG_REDIRECTS) {
        throw new Error('Đường dẫn sản phẩm chuyển hướng quá nhiều lần (tối đa 3 lần)');
      }
      const location = res.headers.get('Location') || res.headers.get('location') || '';
      if (!location.trim()) {
        throw new Error('Máy chủ chuyển hướng nhưng không trả về địa chỉ đích hợp lệ');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      assertAllowedWebhookUrl(nextUrl, allowLocal);
      if (new URL(nextUrl).origin !== initialOrigin) {
        delete headers.Authorization;
        delete headers['X-Api-Key'];
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (!res) {
    throw new Error('Không nhận được phản hồi từ API sản phẩm');
  }
  if (!res.ok) {
    throw new Error(`API sản phẩm trả về mã lỗi ${res.status}`);
  }
  const bytes = await readResponseBytesBounded(
    res,
    MAX_CATALOG_BYTES,
    'Dữ liệu danh sách sản phẩm vượt quá giới hạn 1 MB',
  );
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('API sản phẩm không trả về dữ liệu JSON hợp lệ');
  }
}

export interface MergedCatalogResult {
  items: CatalogItem[];
  remote_count: number;
  preset_count: number;
  api_configured: boolean;
  catalog_mapping: CatalogFieldMapping;
  source_error: string | null;
}

/** Loads & merges D1 preset items with remote catalog_api_url items using saved catalog_mapping. */
export async function loadMergedCatalog(
  settings: AppSettings,
  allowLocal: boolean,
): Promise<MergedCatalogResult> {
  let remoteItems: CatalogItem[] = [];
  let sourceError: string | null = null;

  if (settings.catalog_api_url) {
    try {
      const raw = await fetchRemoteCatalogPayload(
        settings.catalog_api_url,
        settings.catalog_api_key,
        allowLocal,
      );
      remoteItems = normalizeCatalogPayload(raw, settings.catalog_mapping);
    } catch (err) {
      sourceError = err instanceof Error ? err.message : 'Không tải được dữ liệu từ API sản phẩm';
    }
  }

  const merged: CatalogItem[] = [];
  const seen = new Set<string>();
  for (const item of [...settings.catalog_preset_items, ...remoteItems]) {
    const key = `${item.name.toLowerCase()}::${item.price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  return {
    items: merged,
    remote_count: remoteItems.length,
    preset_count: settings.catalog_preset_items.length,
    api_configured: Boolean(settings.catalog_api_url),
    catalog_mapping: settings.catalog_mapping,
    source_error: sourceError,
  };
}
