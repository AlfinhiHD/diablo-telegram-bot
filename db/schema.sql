CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY,
  profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'expense',
  amount BIGINT NOT NULL DEFAULT 0,
  item TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Lainnya',
  intent TEXT NOT NULL DEFAULT 'WANT',
  wallet_id TEXT NOT NULL DEFAULT '',
  wallet_name TEXT NOT NULL DEFAULT '',
  payment_method TEXT NOT NULL DEFAULT 'QRIS',
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'telegram',
  time_known BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_transactions_user_created_at
  ON transactions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS advisor_history (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  question TEXT NOT NULL DEFAULT '',
  reply TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_advisor_history_user_created_at
  ON advisor_history (user_id, created_at DESC);
