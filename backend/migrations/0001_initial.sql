CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK (platform IN ('pdd', 'taobao', 'jd')),
  platform_order_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  paid_at TEXT,
  total_amount_minor INTEGER NOT NULL CHECK (total_amount_minor >= 0),
  paid_amount_minor INTEGER CHECK (paid_amount_minor IS NULL OR paid_amount_minor >= 0),
  refund_amount_minor INTEGER CHECK (refund_amount_minor IS NULL OR refund_amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (currency = 'CNY'),
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  UNIQUE (platform, platform_order_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_created
  ON orders (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_platform_created
  ON orders (platform, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status
  ON orders (platform, status, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_pk INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('pdd', 'taobao', 'jd')),
  platform_order_id TEXT NOT NULL,
  platform_item_id TEXT NOT NULL,
  sku_id TEXT,
  title TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor INTEGER NOT NULL CHECK (line_total_minor >= 0),
  status TEXT NOT NULL DEFAULT 'unknown',
  updated_at_utc TEXT NOT NULL,
  UNIQUE (platform, platform_order_id, platform_item_id),
  FOREIGN KEY (platform, platform_order_id)
    REFERENCES orders(platform, platform_order_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_items_order
  ON order_items (order_pk);

CREATE INDEX IF NOT EXISTS idx_order_items_sku
  ON order_items (sku_id);

CREATE INDEX IF NOT EXISTS idx_order_items_title
  ON order_items (title);

-- A batch_id is unique within a platform. Replaying the same batch payload is safe.
CREATE TABLE IF NOT EXISTS ingest_batches (
  idempotency_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('pdd', 'taobao', 'jd')),
  batch_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 1,
  result_json TEXT,
  last_error TEXT,
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  completed_at_utc TEXT,
  UNIQUE (platform, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_ingest_batches_platform_created
  ON ingest_batches (platform, created_at_utc DESC);

CREATE TABLE IF NOT EXISTS sync_state (
  platform TEXT PRIMARY KEY CHECK (platform IN ('pdd', 'taobao', 'jd')),
  cursor_value TEXT,
  last_batch_id TEXT,
  last_synced_at_utc TEXT
);