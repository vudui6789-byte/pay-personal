-- Performance & Security Upgrade: FTS5 full-text search, O(1) global stats triggers,
-- covering/partial indexes, and OAuth refresh token replay detection column.

-- 1. OAuth 2.1 refresh token replay detection column
ALTER TABLE mcp_oauth_tokens ADD COLUMN previous_refresh_token_hash TEXT;

-- 2. Covering, composite, and partial indexes for hot paths
CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(transaction_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_order_id ON transactions(order_id);
CREATE INDEX IF NOT EXISTS idx_transactions_bank_code ON transactions(bank_code);
CREATE INDEX IF NOT EXISTS idx_transactions_type_date_id ON transactions(transaction_type, transaction_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_bank_type_date ON transactions(bank_code, transaction_type, transaction_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_acc_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_acc_bal_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC) WHERE balance_after IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_date_cover ON transactions(transaction_date, transaction_type, bank_code, account_number, amount);
CREATE INDEX IF NOT EXISTS idx_transactions_wh_status ON transactions(webhook_status);
CREATE INDEX IF NOT EXISTS idx_transactions_dedupe_v2 ON transactions(bank_code, transaction_type, amount, order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_ref ON transactions(reference_code) WHERE reference_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inbound_events_received_at ON inbound_events(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbound_events_status_id ON inbound_events(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_inbound_events_channel_status_id ON inbound_events(channel, status, id DESC);

CREATE INDEX IF NOT EXISTS idx_deliveries_tx ON webhook_deliveries(transaction_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_created ON webhook_deliveries(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_links_pending_expires ON payment_links(expires_at) WHERE status = 'pending' AND expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window ON auth_rate_limits(window_start);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_client_active ON mcp_oauth_tokens(client_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_prev_rt ON mcp_oauth_tokens(previous_refresh_token_hash) WHERE previous_refresh_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_admin_sessions_lookup ON admin_sessions(revoked_at, expires_at, last_used_at DESC, id DESC);

-- 3. O(1) Global Transaction Stats table + backfill + atomic triggers
CREATE TABLE IF NOT EXISTS tx_global_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_count INTEGER NOT NULL DEFAULT 0,
  wh_success_count INTEGER NOT NULL DEFAULT 0,
  wh_failed_count INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count)
SELECT
  1,
  COUNT(*),
  COALESCE(SUM(CASE WHEN webhook_status = 'success' THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END), 0)
FROM transactions;

CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ai AFTER INSERT ON transactions BEGIN
  INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count) VALUES (1, 0, 0, 0);
  UPDATE tx_global_stats
  SET total_count = total_count + 1,
      wh_success_count = wh_success_count + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END,
      wh_failed_count = wh_failed_count + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ad AFTER DELETE ON transactions BEGIN
  UPDATE tx_global_stats
  SET total_count = MAX(0, total_count - 1),
      wh_success_count = MAX(0, wh_success_count - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END),
      wh_failed_count = MAX(0, wh_failed_count - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_tx_stats_au_wh AFTER UPDATE OF webhook_status ON transactions
WHEN OLD.webhook_status IS NOT NEW.webhook_status BEGIN
  UPDATE tx_global_stats
  SET wh_success_count = MAX(0, wh_success_count
        - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END
        + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END),
      wh_failed_count = MAX(0, wh_failed_count
        - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
        + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
  WHERE id = 1;
END;

-- 4. External-content FTS5 virtual table + sync triggers (Vietnamese diacritic-insensitive)
CREATE VIRTUAL TABLE IF NOT EXISTS transactions_fts USING fts5(
  order_id,
  reference_code,
  account_number,
  sender_name,
  description,
  content='transactions',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ai AFTER INSERT ON transactions BEGIN
  INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
  VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
END;

CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ad AFTER DELETE ON transactions BEGIN
  INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
  VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
END;

CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_au AFTER UPDATE OF order_id, reference_code, account_number, sender_name, description ON transactions BEGIN
  INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
  VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
  INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
  VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
END;

-- 5. One-time FTS5 index rebuild + readiness marker
INSERT INTO transactions_fts(transactions_fts) VALUES('rebuild');
INSERT INTO settings (key, value, updated_at)
VALUES ('fts_v1_ready', '1', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at;
