import { describe, expect, it } from 'vitest';
import {
  crc16,
  generateVietQRPayload,
  buildVietQRImageUrl,
  getSmartVndSuggestions,
  normalizeAccountNumber,
} from '../src/shared/vietqr';
import { findBank, VIETQR_BANKS } from '../src/shared/banks';

describe('VietQR & Banks Catalog', () => {
  it('resolves major Vietnamese banks by code, shortName, or BIN', () => {
    expect(VIETQR_BANKS.length).toBeGreaterThanOrEqual(35);
    expect(findBank('TPB')?.bin).toBe('970423');
    expect(findBank('Vietcombank')?.code).toBe('VCB');
    expect(findBank('970416')?.code).toBe('ACB');
    expect(findBank('Cake by VPBank')?.code).toBe('CAKE');
  });

  it('generates valid EMVCo NAPAS247 QR strings with accurate CRC16', () => {
    const dynamicQr = generateVietQRPayload({
      bin: '970423',
      accountNumber: '1234567890',
      amount: 150000,
      addInfo: 'DH1024',
    });
    expect(dynamicQr.startsWith('000201010212')).toBe(true);
    expect(dynamicQr).toContain('A000000727');
    expect(dynamicQr).toContain('1234567890');
    expect(dynamicQr).toContain('5406150000');
    expect(dynamicQr).toContain('0806DH1024');
    // Verify trailing CRC16 matches payload prefix including '6304'
    const bodyWithoutCrc = dynamicQr.slice(0, -4);
    const expectedCrc = crc16(bodyWithoutCrc);
    expect(dynamicQr.slice(-4)).toBe(expectedCrc);
  });

  it('generates static QR (tag 01 = 11) when amount is omitted or zero', () => {
    const staticQr = generateVietQRPayload({
      bin: '970416',
      accountNumber: '10203040',
    });
    expect(staticQr.startsWith('000201010211')).toBe(true);
  });

  it('builds VietQR image URL with query params', () => {
    const url = buildVietQRImageUrl({
      bankCode: 'ACB',
      accountNumber: '10203040',
      accountHolder: 'NGUYEN VAN A',
      amount: 50000,
      addInfo: 'DH999',
    });
    expect(url).toContain('https://img.vietqr.io/image/ACB-10203040-compact2.png');
    expect(url).toContain('amount=50000');
    expect(url).toContain('addInfo=DH999');
  });

  it('suggests scaled VND amounts for short prefixes and omits already-aligned full amounts', () => {
    expect(getSmartVndSuggestions(35)).toEqual([35_000, 350_000, 3_500_000, 35_000_000]);
    expect(getSmartVndSuggestions(125)).toEqual([125_000, 1_250_000, 12_500_000, 125_000_000]);
    expect(getSmartVndSuggestions(5)).toEqual([5_000, 50_000, 500_000, 5_000_000]);
    expect(getSmartVndSuggestions(0)).toEqual([]);
    expect(getSmartVndSuggestions(150_000)).toEqual([]);
  });

  it('normalizes spaces, NBSP, hyphens, and dots in account numbers across VietQR helpers', () => {
    expect(normalizeAccountNumber(' 6923\u00A08686-888. ')).toBe('69238686888');
    expect(normalizeAccountNumber('**** 8686 888')).toBe('****8686888');
    expect(normalizeAccountNumber(null)).toBe('');

    const spaced = generateVietQRPayload({
      bin: '970423',
      accountNumber: '6923 8686 888',
      amount: 10000,
      addInfo: 'TEST',
    });
    const clean = generateVietQRPayload({
      bin: '970423',
      accountNumber: '69238686888',
      amount: 10000,
      addInfo: 'TEST',
    });
    expect(spaced).toBe(clean);

    const spacedImg = buildVietQRImageUrl({
      bankCode: 'TPB',
      accountNumber: '6923 8686 888',
    });
    const cleanImg = buildVietQRImageUrl({
      bankCode: 'TPB',
      accountNumber: '69238686888',
    });
    expect(spacedImg).toBe(cleanImg);
    expect(spacedImg).toContain('/TPB-69238686888-compact2.png');

    const nickQr = generateVietQRPayload({
      bin: '970423',
      accountNumber: 'xinmotnghin',
      amount: 10000,
    });
    expect(nickQr).toContain('QRIBFTTA');
    expect(nickQr).toContain('xinmotnghin');
    expect(nickQr.slice(-4)).toBe(crc16(nickQr.slice(0, -4)));
  });
});
