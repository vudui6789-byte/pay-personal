import { readResponseBytesBounded } from './catalog-fetcher';

export interface AutoBindEmailDomainInput {
  domain: string;
  localPart?: string;
  catchAll?: boolean;
  workerName?: string;
  apiToken: string;
}

export interface AutoBindEmailDomainResult {
  zone_id: string;
  zone_name: string;
  domain: string;
  email_address: string;
  worker_name: string;
  mode: 'catch_all' | 'created' | 'updated';
  dns_status: string;
  rule_id: string;
}

interface CfApiEnvelope<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
}

interface CfZoneItem {
  id: string;
  name: string;
  status?: string;
}

interface CfRoutingRule {
  id: string;
  name?: string;
  enabled?: boolean;
  matchers?: Array<{ type?: string; field?: string; value?: string }>;
  actions?: Array<{ type?: string; value?: string[] }>;
}

function normalizeDomainHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.+$/, '');
}

function buildZoneCandidates(domain: string): string[] {
  const parts = domain.split('.').filter(Boolean);
  const candidates: string[] = [];
  for (let i = 0; i <= Math.max(0, parts.length - 2); i++) {
    candidates.push(parts.slice(i).join('.'));
  }
  return candidates;
}

async function cfRequest<T>(
  path: string,
  apiToken: string,
  init: RequestInit = {},
): Promise<{ status: number; data: CfApiEnvelope<T> }> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const bytes = await readResponseBytesBounded(
    res,
    256 * 1024,
    'Phản hồi từ Cloudflare API vượt quá 256 KB',
  );
  let data: CfApiEnvelope<T>;
  try {
    data = JSON.parse(new TextDecoder().decode(bytes)) as CfApiEnvelope<T>;
  } catch {
    throw new Error(`Cloudflare API trả về dữ liệu không phải JSON (HTTP ${res.status})`);
  }
  return { status: res.status, data };
}

function formatCfErrors(data: CfApiEnvelope<unknown>, fallback: string): string {
  const msg = (data.errors || [])
    .map((e) => e.message)
    .filter(Boolean)
    .join('; ');
  return msg || fallback;
}

export async function autoBindCloudflareEmailDomain(
  input: AutoBindEmailDomainInput,
): Promise<AutoBindEmailDomainResult> {
  const domain = normalizeDomainHost(input.domain);
  if (!domain || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(domain)) {
    throw new Error('Tên miền không hợp lệ (VD: tenmien.com hoặc notify.tenmien.com)');
  }

  const token = (input.apiToken || '').trim();
  if (!token || token.length < 20) {
    throw new Error(
      'Thiếu Cloudflare API Token (cần quyền Zone:Read, DNS:Edit và Email Routing Rules:Edit)',
    );
  }

  const workerName = (input.workerName || 'pay-personal').trim() || 'pay-personal';
  const catchAll = Boolean(input.catchAll);
  const cleanLocal = (input.localPart || 'pay')
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9._+-]/g, '');
  if (!catchAll && !cleanLocal) {
    throw new Error('Tên hộp thư (phần trước @) không hợp lệ (VD: pay, nganhang)');
  }

  // 1. Find active Zone in Cloudflare (supports root domain & subdomain)
  const candidates = buildZoneCandidates(domain);
  let matchedZone: CfZoneItem | null = null;
  for (const candidate of candidates) {
    const zRes = await cfRequest<CfZoneItem[]>(
      `/zones?name=${encodeURIComponent(candidate)}&status=active`,
      token,
    );
    if (!zRes.data.success) {
      throw new Error(
        formatCfErrors(zRes.data, `Không kiểm tra được Zone trên Cloudflare (HTTP ${zRes.status})`),
      );
    }
    if (Array.isArray(zRes.data.result) && zRes.data.result.length > 0) {
      matchedZone = zRes.data.result[0];
      break;
    }
  }

  if (!matchedZone) {
    throw new Error(
      `Không tìm thấy tên miền "${domain}" (hoặc zone cha) đang Active trong tài khoản Cloudflare của API Token này.`,
    );
  }

  // 2. Ensure Email Routing & MX/SPF DNS records are enabled on the domain/subdomain
  let dnsStatus = 'ready';
  const dnsRes = await cfRequest<{ enabled?: boolean; status?: string }>(
    `/zones/${matchedZone.id}/email/routing/dns`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ name: domain }),
    },
  );
  if (!dnsRes.data.success) {
    const errMsg = formatCfErrors(dnsRes.data, '');
    // Ignore "already enabled / exists" conflicts, verify status via GET /email/routing
    const statusCheck = await cfRequest<{ enabled?: boolean; status?: string }>(
      `/zones/${matchedZone.id}/email/routing`,
      token,
    );
    if (statusCheck.data.success && statusCheck.data.result?.enabled) {
      dnsStatus = statusCheck.data.result.status || 'already_enabled';
    } else if (/already|exists|enabled|configured/i.test(errMsg)) {
      dnsStatus = 'already_enabled';
    } else {
      throw new Error(errMsg || `Không bật được Email Routing DNS cho ${domain}`);
    }
  } else {
    dnsStatus = dnsRes.data.result?.status || 'enabled';
  }

  // 3. Idempotent Catch-All OR Literal Rule targeting Worker
  if (catchAll) {
    const catchRes = await cfRequest<CfRoutingRule>(
      `/zones/${matchedZone.id}/email/routing/rules/catch_all`,
      token,
      {
        method: 'PUT',
        body: JSON.stringify({
          name: `Pay Personal Catch-All (${domain})`,
          enabled: true,
          matchers: [{ type: 'all' }],
          actions: [{ type: 'worker', value: [workerName] }],
        }),
      },
    );
    if (!catchRes.data.success || !catchRes.data.result) {
      throw new Error(
        formatCfErrors(catchRes.data, 'Không cập nhật được rule Catch-All sang Worker'),
      );
    }
    return {
      zone_id: matchedZone.id,
      zone_name: matchedZone.name,
      domain,
      email_address: `*@${domain}`,
      worker_name: workerName,
      mode: 'catch_all',
      dns_status: dnsStatus,
      rule_id: catchRes.data.result.id || 'catch_all',
    };
  }

  const targetEmail = `${cleanLocal}@${domain}`;
  const listRes = await cfRequest<CfRoutingRule[]>(
    `/zones/${matchedZone.id}/email/routing/rules?per_page=50`,
    token,
  );
  if (!listRes.data.success) {
    throw new Error(
      formatCfErrors(listRes.data, 'Không đọc được danh sách Email Routing Rules hiện tại'),
    );
  }

  const existingRule = (listRes.data.result || []).find((rule) =>
    (rule.matchers || []).some(
      (m) =>
        m.type === 'literal' &&
        m.field === 'to' &&
        (m.value || '').toLowerCase() === targetEmail.toLowerCase(),
    ),
  );

  const ruleBody = {
    name: `Pay Personal Auto (${targetEmail})`,
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: targetEmail }],
    actions: [{ type: 'worker', value: [workerName] }],
  };

  if (existingRule) {
    const updRes = await cfRequest<CfRoutingRule>(
      `/zones/${matchedZone.id}/email/routing/rules/${existingRule.id}`,
      token,
      {
        method: 'PUT',
        body: JSON.stringify(ruleBody),
      },
    );
    if (!updRes.data.success || !updRes.data.result) {
      throw new Error(
        formatCfErrors(updRes.data, `Không cập nhật được rule cho ${targetEmail}`),
      );
    }
    return {
      zone_id: matchedZone.id,
      zone_name: matchedZone.name,
      domain,
      email_address: targetEmail,
      worker_name: workerName,
      mode: 'updated',
      dns_status: dnsStatus,
      rule_id: updRes.data.result.id || existingRule.id,
    };
  }

  const createRes = await cfRequest<CfRoutingRule>(
    `/zones/${matchedZone.id}/email/routing/rules`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(ruleBody),
    },
  );
  if (!createRes.data.success || !createRes.data.result) {
    throw new Error(
      formatCfErrors(createRes.data, `Không tạo được Email Routing rule cho ${targetEmail}`),
    );
  }

  return {
    zone_id: matchedZone.id,
    zone_name: matchedZone.name,
    domain,
    email_address: targetEmail,
    worker_name: workerName,
    mode: 'created',
    dns_status: dnsStatus,
    rule_id: createRes.data.result.id,
  };
}
