import { describe, expect, it } from 'vitest';
import {
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqualStr,
  verifyWebhookSignature,
  signAdminSession,
  verifyAdminSession,
} from '../src/worker/crypto';

describe('Web Crypto & Session Security', () => {
  it('computes deterministic SHA-256 and HMAC-SHA256 hex digests', async () => {
    const h = await sha256Hex('hello-pay');
    expect(h).toHaveLength(64);
    const sig = await hmacSha256Hex('secret123', '{"amount":5000}');
    expect(sig).toHaveLength(64);
  });

  it('performs constant-time string equality accurately across equal and unequal lengths', async () => {
    expect(await timingSafeEqualStr('abc123XYZ', 'abc123XYZ')).toBe(true);
    expect(await timingSafeEqualStr('abc123XYZ', 'abc123XYz')).toBe(false);
    expect(await timingSafeEqualStr('short', 'much-longer-secret')).toBe(false);
    expect(await timingSafeEqualStr('', '')).toBe(true);
  });

  it('verifies both raw-body HMAC and SePay timestamped HMAC signatures', async () => {
    const secret = 'whsec_test_999';
    const body = JSON.stringify({ id: 1, transferAmount: 250000 });

    const rawSig = await hmacSha256Hex(secret, body);
    expect(await verifyWebhookSignature(secret, body, `sha256=${rawSig}`)).toBe(true);
    expect(await verifyWebhookSignature(secret, body, `sha256=deadbeef`)).toBe(false);

    const ts = String(Math.floor(Date.now() / 1000));
    const sepaySig = await hmacSha256Hex(secret, `${ts}.${body}`);
    expect(await verifyWebhookSignature(secret, body, `sha256=${sepaySig}`, ts)).toBe(true);
  });

  it('signs and verifies admin session tokens and rejects expired or tampered tokens', async () => {
    const secret = 'admin-secret-key';
    const token = await signAdminSession(secret, 3600);
    expect(await verifyAdminSession(token, secret)).toBe(true);
    expect(await verifyAdminSession(token, 'wrong-secret')).toBe(false);
    expect(await verifyAdminSession(`${token}tampered`, secret)).toBe(false);

    const expired = await signAdminSession(secret, -10);
    expect(await verifyAdminSession(expired, secret)).toBe(false);
    expect(await verifyAdminSession(token, '   ')).toBe(false);
    await expect(hmacSha256Hex('', 'payload')).rejects.toThrow(/must not be empty/i);
    await expect(signAdminSession('   ')).rejects.toThrow(/must not be empty/i);
  });
});
