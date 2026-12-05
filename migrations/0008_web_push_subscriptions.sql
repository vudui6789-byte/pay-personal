-- Web Push (VAPID P-256 + RFC 8291 aes128gcm) device subscriptions

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  session_id TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_subs_role ON push_subscriptions(role);
CREATE INDEX IF NOT EXISTS idx_push_subs_session ON push_subscriptions(session_id) WHERE session_id IS NOT NULL;
