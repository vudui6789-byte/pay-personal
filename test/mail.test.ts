import { describe, expect, it } from 'vitest';
import { buildStoredMailPayload, parseStoredMail, STORED_MAIL_PAYLOAD_LIMIT } from '../src/shared/mail';

describe('stored inbound mail', () => {
  it('keeps a long bank email as valid JSON under the storage limit', () => {
    const text = `Nội dung giao dịch DH${'9'.repeat(40000)} hết hạn mức`;
    const payload = buildStoredMailPayload({
      from: 'mailalert@acb.com.vn',
      to: 'pay@example.com',
      subject: 'ACB - Dich vu bao so du tu dong',
      text,
      messageId: '<long@acb.com.vn>',
    });
    expect(payload.length).toBeLessThanOrEqual(STORED_MAIL_PAYLOAD_LIMIT);
    const mail = parseStoredMail(payload);
    expect(mail).not.toBeNull();
    expect(mail?.from).toBe('mailalert@acb.com.vn');
    expect(mail?.text_truncated).toBe(true);
    expect(mail?.text.startsWith('Nội dung giao dịch DH')).toBe(true);
    expect(mail?.message_id).toBe('<long@acb.com.vn>');
  });

  it('reads older payloads that only stored from, subject and text', () => {
    const mail = parseStoredMail(
      JSON.stringify({
        from: 'no-reply@cake.vn',
        to: 'pay@example.com',
        subject: '[CAKE] Thông báo giao dịch thành công',
        text: 'Số tiền +5.000 đ',
      }),
    );
    expect(mail?.text).toBe('Số tiền +5.000 đ');
    expect(mail?.text_truncated).toBe(false);
  });

  it('keeps Gmail confirmation fields readable', () => {
    const payload = buildStoredMailPayload({
      from: 'forwarding-noreply@google.com',
      to: 'pay@example.com',
      subject: 'Xác nhận chuyển tiếp',
      text: 'Mã xác nhận: 91827364',
      extra: {
        confirmationCode: '91827364',
        confirmationLink: 'https://mail.google.com/mail/vf-confirm-token-999',
        requestedBy: 'demo.user@gmail.com',
      },
    });
    const mail = parseStoredMail(payload);
    expect(mail?.confirmation_code).toBe('91827364');
    expect(mail?.confirmation_link).toContain('mail.google.com');
    expect(mail?.requested_by).toBe('demo.user@gmail.com');
  });

  it('ignores webhook JSON that is not an email', () => {
    expect(parseStoredMail(JSON.stringify({ gateway: 'VCB', transferAmount: 1000 }))).toBeNull();
  });
});
