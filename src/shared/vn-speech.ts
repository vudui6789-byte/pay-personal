import type { TransactionRecord } from './types';

const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'] as const;
const SCALE_UNITS = ['', 'nghìn', 'triệu', 'tỷ'] as const;

function readThreeDigits(num: number, showZeroHundreds: boolean): string {
  const hundreds = Math.floor(num / 100);
  const tens = Math.floor((num % 100) / 10);
  const ones = num % 10;
  const parts: string[] = [];

  if (hundreds > 0 || showZeroHundreds) {
    parts.push(`${DIGITS[hundreds]} trăm`);
  }

  if (tens === 0) {
    if (ones > 0) {
      if (hundreds > 0 || showZeroHundreds) {
        parts.push('linh');
      }
      parts.push(DIGITS[ones]);
    }
  } else if (tens === 1) {
    parts.push('mười');
    if (ones === 5) {
      parts.push('lăm');
    } else if (ones > 0) {
      parts.push(DIGITS[ones]);
    }
  } else {
    parts.push(`${DIGITS[tens]} mươi`);
    if (ones === 1) {
      parts.push('mốt');
    } else if (ones === 5) {
      parts.push('lăm');
    } else if (ones > 0) {
      parts.push(DIGITS[ones]);
    }
  }

  return parts.join(' ').trim();
}

export function amountToVietnameseWords(rawAmount: number | string | null | undefined): string {
  const numeric = Math.round(Number(rawAmount) || 0);
  if (!Number.isFinite(numeric) || numeric === 0) {
    return 'không đồng';
  }

  const isNegative = numeric < 0;
  let remaining = Math.abs(numeric);
  const groups: number[] = [];

  while (remaining > 0) {
    groups.push(remaining % 1000);
    remaining = Math.floor(remaining / 1000);
  }

  const parts: string[] = [];
  for (let idx = groups.length - 1; idx >= 0; idx--) {
    const grp = groups[idx];
    const hasHigherGroup = idx < groups.length - 1;

    if (grp > 0) {
      const words = readThreeDigits(grp, hasHigherGroup);
      const unitIndex = idx % 3 === 0 && idx > 0 ? 3 : idx % 3;
      const unit = SCALE_UNITS[unitIndex];
      parts.push(unit ? `${words} ${unit}` : words);
    } else if (idx > 0 && idx % 3 === 0 && groups.slice(idx).some((v) => v > 0)) {
      parts.push('tỷ');
    }
  }

  const phrase = `${parts.join(' ').replace(/\s+/g, ' ').trim()} đồng`;
  return isNegative ? `âm ${phrase}` : phrase;
}

const SPOKEN_BANK_MAP: Record<string, string> = {
  ACB: 'A Cê Bê',
  MB: 'Mờ Bê Bank',
  MBBANK: 'Mờ Bê Bank',
  TPB: 'Tê Pê Bank',
  TPBANK: 'Tê Pê Bank',
  BIDV: 'Bê I Đê Vê',
  VPB: 'Vê Pê Bank',
  VPBANK: 'Vê Pê Bank',
  VIB: 'Vê I Bê',
  SHB: 'Ét Hát Bê',
  OCB: 'Ô Cê Bê',
  MSB: 'Mờ Ét Bê',
  HDB: 'Hát Đê Bank',
  HDBANK: 'Hát Đê Bank',
  LPB: 'Eo Pi Bank',
  LPBANK: 'Eo Pi Bank',
  SCB: 'Ét Cê Bê',
  NCB: 'En Cê Bê',
  PGB: 'Pê Gờ Bank',
  CAKE: 'Cake',
  'CAKE BY VPBANK': 'Cake',
  MOMO: 'MoMo',
  VCB: 'Vietcombank',
  TCB: 'Techcombank',
  ICB: 'VietinBank',
  STB: 'Sacombank',
  VBA: 'Agribank',
};

export function spokenBankName(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  const hit = SPOKEN_BANK_MAP[clean.toUpperCase()];
  return hit || clean;
}

export function spokenOrderCode(raw: string): string {
  return raw
    .trim()
    .replace(/[-_]+/g, ' ')
    .split('')
    .map((ch) => (ch === ' ' ? '' : ch))
    .filter(Boolean)
    .join(' ');
}

export function buildTransactionSpeechText(
  tx: Pick<TransactionRecord, 'amount' | 'transaction_type' | 'bank_name' | 'order_id'>,
  opts: { includeBank?: boolean; includeOrder?: boolean } = {},
): string {
  const { includeBank = true, includeOrder = true } = opts;
  const words = amountToVietnameseWords(tx.amount);
  const verb = tx.transaction_type === 'debit' ? 'Đã chi' : 'Đã nhận';
  const prep = tx.transaction_type === 'debit' ? 'từ' : 'vào';

  let sentence = `${verb} ${words}`;
  if (includeBank && tx.bank_name?.trim()) {
    sentence += ` ${prep} ${tx.bank_name.trim()}`;
  }
  if (includeOrder && tx.order_id?.trim()) {
    sentence += `, mã đơn ${tx.order_id.trim()}`;
  }
  return sentence;
}

export function buildTransactionTtsPrompt(
  tx: Pick<TransactionRecord, 'amount' | 'transaction_type' | 'bank_name' | 'order_id'>,
  opts: { includeBank?: boolean; includeOrder?: boolean } = {},
): string {
  const { includeBank = true, includeOrder = true } = opts;
  const words = amountToVietnameseWords(tx.amount);
  const verb = tx.transaction_type === 'debit' ? 'Đã chi' : 'Đã nhận';
  const prep = tx.transaction_type === 'debit' ? 'từ' : 'vào';

  let sentence = `${verb} ${words}`;
  if (includeBank && tx.bank_name?.trim()) {
    sentence += ` ${prep} ${spokenBankName(tx.bank_name)}`;
  }
  if (includeOrder && tx.order_id?.trim()) {
    sentence += `, mã đơn ${spokenOrderCode(tx.order_id)}`;
  }
  return sentence;
}

interface IntlSegmenterLike {
  new (
    locale: string,
    opts: { granularity: 'sentence' | 'word' | 'grapheme' },
  ): { segment(input: string): Iterable<{ segment: string }> };
}

export function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitOverlongClause(text: string, maxLen: number): string[] {
  const out: string[] = [];
  let remaining = text.trim();
  while (remaining.length > maxLen) {
    let splitIdx = -1;
    for (let i = maxLen; i >= Math.floor(maxLen * 0.45); i--) {
      const ch = remaining[i];
      if (ch === ',' || ch === '.' || ch === ';' || ch === ':' || ch === '!' || ch === '?' || ch === ' ') {
        splitIdx = ch === ' ' ? i : i + 1;
        break;
      }
    }
    if (splitIdx <= 0) splitIdx = maxLen;
    const head = remaining.slice(0, splitIdx).trim();
    if (head) out.push(head);
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) out.push(remaining);
  return out;
}

export function segmentVietnameseSentences(raw: string, maxChunkLen = 220): string[] {
  const clean = cleanTextForSpeech(raw);
  if (!clean) return [];

  const SegmenterCtor = (Intl as unknown as { Segmenter?: IntlSegmenterLike }).Segmenter;
  let baseSentences: string[];
  if (SegmenterCtor) {
    const seg = new SegmenterCtor('vi', { granularity: 'sentence' });
    baseSentences = Array.from(seg.segment(clean), (s) => s.segment.trim()).filter(Boolean);
  } else {
    baseSentences = clean
      .split(/(?<=[.!?…])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const out: string[] = [];
  for (const s of baseSentences) {
    if (s.length <= maxChunkLen) out.push(s);
    else out.push(...splitOverlongClause(s, maxChunkLen));
  }
  return out.filter(Boolean);
}

export function segmentVietnameseChunks(raw: string, maxChunkLen = 180): string[] {
  const sentences = segmentVietnameseSentences(raw, maxChunkLen);
  if (sentences.length <= 1) return sentences;

  const chunks: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > maxChunkLen && current) {
      chunks.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
