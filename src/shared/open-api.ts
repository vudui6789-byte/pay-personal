import type {
  BankAccountRecord,
  PaymentLinkRecord,
  PaymentLinkStatus,
  TransactionDirection,
  TransactionRecord,
} from './types';
import { generateVietQRPayload } from './vietqr';

export type OpenApiScope = 'events:stream' | 'transactions:read' | 'links:read' | 'links:write';

export const OPEN_API_SCOPES: readonly OpenApiScope[] = [
  'events:stream',
  'transactions:read',
  'links:read',
  'links:write',
] as const;

export interface OpenApiKeyRecord {
  id: number;
  name: string;
  key_prefix: string;
  scopes: OpenApiScope[];
  allowed_banks: string[];
  order_prefixes: string[];
  allowed_origins: string[];
  allow_sensitive: boolean;
  is_active: boolean;
  online_sockets: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OpenApiKeysMeta {
  total_online_sockets: number;
  latest_event_id: number;
  stream_url: string;
  openapi_url: string;
  docs_url: string;
}

export interface OpenApiKeyFilterConfig {
  id: number;
  name: string;
  scopes: OpenApiScope[];
  allowed_banks: string[];
  order_prefixes: string[];
  allowed_origins: string[];
  allow_sensitive: boolean;
}

export interface OpenApiErrorResponse {
  error: string;
  code: string;
  status: number;
  retry_after?: number;
}

export interface OpenApiTransaction {
  id: number;
  bank_code: string;
  bank_name: string;
  account_number: string | null;
  amount: number;
  currency: 'VND';
  transaction_type: TransactionDirection;
  order_code: string | null;
  reference_code: string | null;
  sender_name: string | null;
  description: string;
  transaction_date: string;
  created_at: string;
  balance_after: number | null;
}

export interface OpenApiPaymentLink {
  slug: string;
  order_code: string;
  title: string;
  customer_name: string | null;
  expected_amount: number;
  paid_amount: number;
  remaining_amount: number;
  discount: number;
  status: PaymentLinkStatus;
  bank_code: string;
  bank_bin: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  checkout_url: string;
  qr_image_url: string;
  vietqr_payload: string;
  matched_tx_id: number | null;
  expires_at: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OpenApiPaymentLinkSnapshot {
  slug: string;
  order_code: string;
  status: PaymentLinkStatus;
  expected_amount: number;
  paid_amount: number;
  remaining_amount: number;
  bank_code: string;
  paid_at: string | null;
  updated_at: string;
}

export interface OpenApiBankAccount {
  id: number;
  bank_code: string;
  bank_bin: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  default_prefix: string;
  is_default: boolean;
  qr_image_url: string;
}

export type OpenApiEventType = 'transaction.created' | 'payment_link.updated';

export interface OpenApiEventEnvelope<T = OpenApiTransaction | OpenApiPaymentLinkSnapshot> {
  event_id: number;
  type: OpenApiEventType;
  test: boolean;
  timestamp: string;
  data: T;
}

export interface OpenApiConnectedMessage {
  type: 'connected';
  key_id: number;
  key_name: string;
  scopes: OpenApiScope[];
  latest_event_id: number;
  replayed_count: number;
  missed_events: boolean;
  timestamp: string;
}

export function hasOpenApiScope(
  scopes: readonly OpenApiScope[],
  required: OpenApiScope | readonly OpenApiScope[],
): boolean {
  if (typeof required === 'string') {
    return scopes.includes(required);
  }
  return required.some((s) => scopes.includes(s));
}

export function computeEffectivePaymentLinkStatus(
  link: Pick<PaymentLinkRecord, 'status' | 'expires_at'>,
  nowIso = new Date().toISOString(),
): PaymentLinkStatus {
  if (link.status === 'pending' && link.expires_at && link.expires_at < nowIso) {
    return 'expired';
  }
  return link.status;
}

export function isTxVisibleToKey(
  tx: Pick<TransactionRecord, 'transaction_type' | 'bank_code' | 'order_id'>,
  key: Pick<OpenApiKeyFilterConfig, 'allow_sensitive' | 'allowed_banks' | 'order_prefixes'>,
): boolean {
  if (!key.allow_sensitive && tx.transaction_type !== 'credit') return false;
  if (key.allowed_banks.length > 0) {
    const txBank = (tx.bank_code || '').trim().toUpperCase();
    if (!key.allowed_banks.some((b) => b.trim().toUpperCase() === txBank)) return false;
  }
  if (key.order_prefixes.length > 0) {
    const orderId = (tx.order_id || '').trim().toUpperCase();
    if (!orderId || !key.order_prefixes.some((p) => orderId.startsWith(p.trim().toUpperCase()))) {
      return false;
    }
  }
  return true;
}

export function isLinkVisibleToKey(
  link: Pick<PaymentLinkRecord, 'bank_code' | 'order_code'>,
  key: Pick<OpenApiKeyFilterConfig, 'allowed_banks' | 'order_prefixes'>,
): boolean {
  if (key.allowed_banks.length > 0) {
    const bankCode = (link.bank_code || '').trim().toUpperCase();
    if (!key.allowed_banks.some((b) => b.trim().toUpperCase() === bankCode)) return false;
  }
  if (key.order_prefixes.length > 0) {
    const orderCode = (link.order_code || '').trim().toUpperCase();
    if (!orderCode || !key.order_prefixes.some((p) => orderCode.startsWith(p.trim().toUpperCase()))) {
      return false;
    }
  }
  return true;
}

export function toOpenApiTransaction(
  tx: TransactionRecord,
  allowSensitive: boolean,
): OpenApiTransaction {
  return {
    id: tx.id,
    bank_code: tx.bank_code,
    bank_name: tx.bank_name,
    account_number: tx.account_number,
    amount: tx.amount,
    currency: 'VND',
    transaction_type: tx.transaction_type,
    order_code: tx.order_id,
    reference_code: tx.reference_code,
    sender_name: tx.sender_name,
    description: tx.description || '',
    transaction_date: tx.transaction_date,
    created_at: tx.created_at,
    balance_after: allowSensitive ? tx.balance_after : null,
  };
}

export function toOpenApiPaymentLinkSnapshot(
  link: PaymentLinkRecord,
  nowIso = new Date().toISOString(),
): OpenApiPaymentLinkSnapshot {
  const status = computeEffectivePaymentLinkStatus(link, nowIso);
  const remaining = link.expected_amount > 0 ? Math.max(0, link.expected_amount - link.paid_amount) : 0;
  return {
    slug: link.slug.trim().toLowerCase(),
    order_code: link.order_code,
    status,
    expected_amount: link.expected_amount,
    paid_amount: link.paid_amount,
    remaining_amount: remaining,
    bank_code: link.bank_code,
    paid_at: link.paid_at,
    updated_at: link.updated_at,
  };
}

export function toOpenApiPaymentLink(
  link: PaymentLinkRecord,
  origin: string,
  nowIso = new Date().toISOString(),
): OpenApiPaymentLink {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const status = computeEffectivePaymentLinkStatus(link, nowIso);
  const remaining = link.expected_amount > 0 ? Math.max(0, link.expected_amount - link.paid_amount) : 0;
  let vietqrPayload = '';
  try {
    vietqrPayload = generateVietQRPayload({
      bin: link.bank_bin,
      accountNumber: link.account_number,
      amount: link.expected_amount > 0 ? link.expected_amount : undefined,
      addInfo: link.order_code || undefined,
    });
  } catch {
    vietqrPayload = '';
  }
  const qrParams = new URLSearchParams({
    bank: link.bank_code,
    acc: link.account_number,
    amount: String(link.expected_amount),
    des: link.order_code,
  });
  return {
    slug: link.slug.trim().toLowerCase(),
    order_code: link.order_code,
    title: link.title,
    customer_name: link.customer_name,
    expected_amount: link.expected_amount,
    paid_amount: link.paid_amount,
    remaining_amount: remaining,
    discount: link.discount,
    status,
    bank_code: link.bank_code,
    bank_bin: link.bank_bin,
    bank_name: link.bank_name,
    account_number: link.account_number,
    account_holder: link.account_holder,
    checkout_url: `${cleanOrigin}/pay/${link.slug.trim().toLowerCase()}`,
    qr_image_url: `${cleanOrigin}/img?${qrParams.toString()}`,
    vietqr_payload: vietqrPayload,
    matched_tx_id: link.matched_tx_id,
    expires_at: link.expires_at,
    paid_at: link.paid_at,
    created_at: link.created_at,
    updated_at: link.updated_at,
  };
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const normalize = (t: string) => t.trim().replace(/^W\//i, '');
  const target = normalize(etag);
  return trimmed.split(',').some((part) => normalize(part) === target);
}

export function formatStoredOpenApiEventRow(
  row: { id: number; event_type: string; payload: string; created_at: string },
  key: Pick<OpenApiKeyFilterConfig, 'scopes' | 'allowed_banks' | 'order_prefixes' | 'allow_sensitive'>,
): OpenApiEventEnvelope | null {
  try {
    const parsed = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.event_type === 'transaction.created') {
      if (!hasOpenApiScope(key.scopes, ['events:stream', 'transactions:read'])) return null;
      const tx = parsed as unknown as TransactionRecord;
      if (!isTxVisibleToKey(tx, key)) return null;
      return {
        event_id: Number(row.id),
        type: 'transaction.created',
        test: false,
        timestamp: row.created_at,
        data: toOpenApiTransaction(tx, key.allow_sensitive),
      };
    }
    if (row.event_type === 'payment_link.updated') {
      if (!hasOpenApiScope(key.scopes, ['events:stream', 'links:read'])) return null;
      const link = parsed as unknown as PaymentLinkRecord;
      if (!isLinkVisibleToKey(link, key)) return null;
      return {
        event_id: Number(row.id),
        type: 'payment_link.updated',
        test: false,
        timestamp: row.created_at,
        data: toOpenApiPaymentLinkSnapshot(link, row.created_at),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function toOpenApiBankAccount(account: BankAccountRecord, origin: string): OpenApiBankAccount {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const qrParams = new URLSearchParams({
    bank: account.bank_code,
    acc: account.account_number,
  });
  return {
    id: account.id,
    bank_code: account.bank_code,
    bank_bin: account.bank_bin,
    bank_name: account.bank_name,
    account_number: account.account_number,
    account_holder: account.account_holder,
    default_prefix: account.default_prefix,
    is_default: account.is_default,
    qr_image_url: `${cleanOrigin}/img?${qrParams.toString()}`,
  };
}
