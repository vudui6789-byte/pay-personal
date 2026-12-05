import React, { useRef, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, ClipboardPaste, ShieldCheck, XCircle } from 'lucide-react';
import type { ReceiptVerificationResult } from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import { api, staffApi } from '../api';
import { useToast } from './Toast';
import { fileToBoundedDataUrl } from '../push';

export function ReceiptVisionChecker({
  staffToken,
  compact = false,
}: {
  staffToken?: string;
  compact?: boolean;
}) {
  const [expectedOrderCode, setExpectedOrderCode] = useState('');
  const [expectedAmountText, setExpectedAmountText] = useState('');
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ReceiptVerificationResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { notify } = useToast();

  const analyzeBlob = async (blob: Blob) => {
    setChecking(true);
    try {
      const dataUrl = await fileToBoundedDataUrl(blob);
      setPreviewUrl(dataUrl);
      const parsedExpectedAmount = Number(expectedAmountText.replace(/\D/g, ''));
      const payload = {
        image_data_url: dataUrl,
        expected_order_code: expectedOrderCode.trim() || undefined,
        expected_amount: Number.isFinite(parsedExpectedAmount) && parsedExpectedAmount > 0 ? parsedExpectedAmount : undefined,
      };
      const res = staffToken
        ? await staffApi.verifyTransferReceipt(staffToken, payload)
        : await api.verifyTransferReceipt(payload);
      setResult(res.data);
      if (res.data.verdict === 'matched_ledger') {
        notify('Ảnh biên lai đã khớp biến động thật trong sổ giao dịch', 'ok');
      } else if (res.data.verdict === 'account_mismatch') {
        notify('Cảnh báo: Sai tài khoản nhận hoặc ngoài phạm vi', 'error');
      } else {
        notify('Chưa thấy biến động vào sổ — không tự động gạch nợ', 'info');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể kiểm tra ảnh biên lai', 'error');
    } finally {
      setChecking(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void analyzeBlob(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((item) => item.type.startsWith('image/'));
    if (!imgItem) return;
    const blob = imgItem.getAsFile();
    if (blob) {
      e.preventDefault();
      void analyzeBlob(blob);
    }
  };

  const verdictBadgeClass =
    result?.verdict === 'matched_ledger'
      ? 'badge badge-success'
      : result?.verdict === 'account_mismatch'
        ? 'badge badge-danger'
        : 'badge badge-warning';

  const VerdictIcon =
    result?.verdict === 'matched_ledger'
      ? CheckCircle2
      : result?.verdict === 'account_mismatch'
        ? XCircle
        : AlertTriangle;

  return (
    <section className="panel" onPaste={handlePaste}>
      <div className="panel-header">
        <div>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <ShieldCheck size={16} aria-hidden="true" />
            <span>Kiểm tra ảnh biên lai chuyển khoản (Workers AI Vision)</span>
          </h2>
          <p className="panel-sub">
            Ảnh biên lai chỉ đối chiếu sổ thật (read-only), KHÔNG tự động cộng tiền hay gạch nợ.
          </p>
        </div>
        {result && (
          <span className={verdictBadgeClass} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <VerdictIcon size={13} aria-hidden="true" />
            <span>{result.verdict_label}</span>
          </span>
        )}
      </div>

      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div
          style={{
            display: 'flex',
            gap: 8,
            flexWrap: 'wrap',
            alignItems: 'center',
          }}
        >
          <input
            className="input"
            style={{ flex: '1 1 150px', maxWidth: 200 }}
            placeholder="Mã đơn dự kiến (VD: DH901)"
            value={expectedOrderCode}
            onChange={(e) => setExpectedOrderCode(e.target.value)}
          />
          <input
            className="input"
            style={{ flex: '1 1 150px', maxWidth: 200 }}
            placeholder="Số tiền dự kiến (VND)"
            inputMode="numeric"
            value={expectedAmountText}
            onChange={(e) => setExpectedAmountText(e.target.value)}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={checking}
            onClick={() => fileInputRef.current?.click()}
          >
            <Camera size={14} aria-hidden="true" />
            <span>{checking ? 'Đang đối chiếu AI...' : 'Chọn / chụp ảnh bill'}</span>
          </button>
          {!compact && (
            <span style={{ fontSize: '12px', color: 'var(--ink-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ClipboardPaste size={13} aria-hidden="true" />
              <span>Hoặc nhấn Ctrl+V dán trực tiếp ảnh Zalo / Messenger</span>
            </span>
          )}
        </div>

        {result && (
          <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Ảnh biên lai"
                  style={{
                    width: compact ? 64 : 84,
                    height: compact ? 64 : 84,
                    objectFit: 'cover',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle)',
                  }}
                />
              )}
              <div style={{ flex: 1, minWidth: 200, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 6, fontSize: '12.5px' }}>
                <div>
                  <span style={{ color: 'var(--ink-muted)' }}>Số tiền trích xuất: </span>
                  <strong className="mono">
                    {result.extracted.amount ? formatVND(result.extracted.amount) : 'Không rõ'}
                  </strong>
                </div>
                <div>
                  <span style={{ color: 'var(--ink-muted)' }}>Ngân hàng / STK nhận: </span>
                  <strong className="mono">
                    {result.extracted.bank_code || '?'} · {result.extracted.recipient_account || '?'}
                  </strong>
                </div>
                <div>
                  <span style={{ color: 'var(--ink-muted)' }}>Nội dung CK: </span>
                  <span>{result.extracted.transfer_content || '—'}</span>
                </div>
                <div>
                  <span style={{ color: 'var(--ink-muted)' }}>Mã tham chiếu: </span>
                  <span className="mono">{result.extracted.reference_code || '—'}</span>
                </div>
              </div>
            </div>

            {result.matched_transaction && (
              <div style={{ fontSize: '12.5px', color: 'var(--ink-primary)' }}>
                <strong>Khớp giao dịch #{result.matched_transaction.id}:</strong>{' '}
                <span className="mono">+{formatVND(result.matched_transaction.amount)}</span>{' '}
                {result.matched_transaction.order_id ? `(${result.matched_transaction.order_id})` : ''} —{' '}
                {result.matched_transaction.content}
              </div>
            )}

            {result.warnings.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: '12px', color: 'var(--ink-secondary)' }}>
                {result.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
