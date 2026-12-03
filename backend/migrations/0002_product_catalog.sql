CREATE TABLE IF NOT EXISTS product_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK (platform IN ('pdd', 'taobao', 'jd')),
  source_offer_id TEXT NOT NULL,
  title TEXT NOT NULL,
  brand TEXT,
  model TEXT,
  model_signature TEXT,
  sku_signature TEXT,
  specifications_json TEXT NOT NULL DEFAULT '{}',
  package_quantity INTEGER CHECK (package_quantity IS NULL OR package_quantity > 0),
  condition TEXT NOT NULL CHECK (condition IN ('new', 'used', 'refurbished')),
  seller TEXT,
  seller_type TEXT NOT NULL DEFAULT 'unknown' CHECK (seller_type IN ('official', 'self_operated', 'authorized', 'unknown')),
  product_url TEXT,
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  shipping_minor INTEGER CHECK (shipping_minor IS NULL OR shipping_minor >= 0),
  price_kind TEXT NOT NULL CHECK (price_kind IN ('listing', 'promotion', 'group_buy', 'subsidy', 'user_reported')),
  price_evidence TEXT NOT NULL CHECK (price_evidence IN ('detail_page', 'search_snippet', 'user_provided')),
  availability TEXT NOT NULL DEFAULT 'unknown' CHECK (availability IN ('in_stock', 'out_of_stock', 'unknown')),
  observed_at TEXT NOT NULL,
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  UNIQUE (platform, source_offer_id)
);
CREATE INDEX IF NOT EXISTS idx_product_offers_model ON product_offers (model_signature, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_product_offers_sku ON product_offers (sku_signature, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_product_offers_platform_observed ON product_offers (platform, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_product_offers_brand_model ON product_offers (brand, model);

CREATE TABLE IF NOT EXISTS product_ingest_batches (
  batch_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  result_json TEXT,
  created_at_utc TEXT NOT NULL,
  completed_at_utc TEXT
);
CREATE INDEX IF NOT EXISTS idx_product_ingest_batches_created ON product_ingest_batches (created_at_utc DESC);
