import { describe, expect, it } from 'vitest';
import {
  amountToVietnameseWords,
  buildTransactionSpeechText,
  buildTransactionTtsPrompt,
  cleanTextForSpeech,
  segmentVietnameseChunks,
  segmentVietnameseSentences,
} from '../src/shared/vn-speech';

describe('Vietnamese Amount-to-Speech', () => {
  it('converts VND numbers to natural Vietnamese words across edge cases', () => {
    expect(amountToVietnameseWords(0)).toBe('không đồng');
    expect(amountToVietnameseWords(5)).toBe('năm đồng');
    expect(amountToVietnameseWords(15)).toBe('mười lăm đồng');
    expect(amountToVietnameseWords(21)).toBe('hai mươi mốt đồng');
    expect(amountToVietnameseWords(25)).toBe('hai mươi lăm đồng');
    expect(amountToVietnameseWords(105)).toBe('một trăm linh năm đồng');
    expect(amountToVietnameseWords(284416)).toBe('hai trăm tám mươi bốn nghìn bốn trăm mười sáu đồng');
    expect(amountToVietnameseWords(1_000_000)).toBe('một triệu đồng');
    expect(amountToVietnameseWords(1_015_000)).toBe('một triệu không trăm mười lăm nghìn đồng');
    expect(amountToVietnameseWords(1_000_000_000)).toBe('một tỷ đồng');
    expect(amountToVietnameseWords(1_000_005_000)).toBe('một tỷ không trăm linh năm nghìn đồng');
    expect(amountToVietnameseWords(-50_000)).toBe('âm năm mươi nghìn đồng');
  });

  it('builds transaction speech sentences for credit and debit with optional bank and order', () => {
    expect(
      buildTransactionSpeechText(
        {
          amount: 250_000,
          transaction_type: 'credit',
          bank_name: 'MoMo',
          order_id: 'DH1024',
        },
        { includeBank: true, includeOrder: true },
      ),
    ).toBe('Đã nhận hai trăm năm mươi nghìn đồng vào MoMo, mã đơn DH1024');

    expect(
      buildTransactionSpeechText(
        {
          amount: 120_000,
          transaction_type: 'debit',
          bank_name: 'TPBank',
          order_id: null,
        },
        { includeBank: true, includeOrder: true },
      ),
    ).toBe('Đã chi một trăm hai mươi nghìn đồng từ TPBank');

    expect(
      buildTransactionSpeechText(
        {
          amount: 500_000,
          transaction_type: 'credit',
          bank_name: 'ACB',
          order_id: 'ORD99',
        },
        { includeBank: false, includeOrder: false },
      ),
    ).toBe('Đã nhận năm trăm nghìn đồng');
  });

  it('builds phonetic Vietnamese TTS prompts for abbreviated bank names and order codes', () => {
    expect(
      buildTransactionTtsPrompt(
        {
          amount: 284_416,
          transaction_type: 'credit',
          bank_name: 'ACB',
          order_id: 'DH1024',
        },
        { includeBank: true, includeOrder: true },
      ),
    ).toBe('Đã nhận hai trăm tám mươi bốn nghìn bốn trăm mười sáu đồng vào A Cê Bê, mã đơn D H 1 0 2 4');
  });

  it('cleans HTML and segments Vietnamese sentences & chunks with Intl.Segmenter', () => {
    expect(cleanTextForSpeech('<p>Xin   chào <strong>bạn</strong>!</p><script>alert(1)</script>')).toBe(
      'Xin chào bạn!',
    );

    const text =
      'Đã nhận hai trăm nghìn đồng vào Vietcombank. Giao dịch mã đơn DH1024 đã hoàn tất! Cảm ơn quý khách.';
    const sentences = segmentVietnameseSentences(text, 200);
    expect(sentences).toEqual([
      'Đã nhận hai trăm nghìn đồng vào Vietcombank.',
      'Giao dịch mã đơn DH1024 đã hoàn tất!',
      'Cảm ơn quý khách.',
    ]);

    // Overlong single sentence splits cleanly on punctuation/words without losing tokens
    const longSentence =
      'Đơn hàng gồm rất nhiều sản phẩm, bao gồm trà sữa trân châu đường đen, cà phê muối, bánh mì thịt nướng đặc biệt, và nước ép cam tươi nguyên chất.';
    const split = segmentVietnameseSentences(longSentence, 60);
    expect(split.length).toBeGreaterThanOrEqual(3);
    for (const part of split) {
      expect(part.length).toBeLessThanOrEqual(60);
    }
    expect(split.join(' ').replace(/\s+/g, ' ')).toBe(longSentence);

    // Chunks coalesce short sentences up to maxChunkLen for fewer TTS HTTP round-trips
    const coalesced = segmentVietnameseChunks(text, 85);
    expect(coalesced.length).toBe(2);
    expect(coalesced[0].length).toBeLessThanOrEqual(85);
  });
});
