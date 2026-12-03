import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
schema = "\n".join(path.read_text(encoding="utf-8") for path in sorted((ROOT / "migrations").glob("*.sql")))

db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
db.executescript(schema)

db.execute(
    """INSERT INTO orders
       (platform, platform_order_id, status, created_at, source_updated_at, paid_at, total_amount_minor,
        currency, created_at_utc, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    ("taobao", "TB-1", "paid", "2026-11-30T10:00:00+08:00", "2026-11-30T10:00:00+08:00", None, 2599, "CNY", "now", "now"),
)
order_pk = db.execute("SELECT id FROM orders WHERE platform=? AND platform_order_id=?", ("taobao", "TB-1")).fetchone()[0]

db.execute(
    """INSERT INTO order_items
       (order_pk, platform, platform_order_id, platform_item_id, sku_id, title, specification,
        quantity, unit_price_minor, line_total_minor, status, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    (order_pk, "taobao", "TB-1", "line-1", "SKU-1", "USB-C cable", "2m", 1, 2599, 2599, "normal", "now"),
)

# Same platform/order/line key must be unique, even when SKU IDs are equal or absent.
try:
    db.execute(
        """INSERT INTO order_items
           (order_pk, platform, platform_order_id, platform_item_id, title, quantity,
            unit_price_minor, line_total_minor, status, updated_at_utc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (order_pk, "taobao", "TB-1", "line-1", "Duplicate line", 1, 2599, 2599, "normal", "now"),
    )
    raise AssertionError("duplicate order line was accepted")
except sqlite3.IntegrityError:
    pass

# Platform + order ID is the order identity.
try:
    db.execute(
        """INSERT INTO orders
           (platform, platform_order_id, status, created_at, source_updated_at, total_amount_minor,
            currency, created_at_utc, updated_at_utc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        ("taobao", "TB-1", "paid", "2026-11-30T10:00:00+08:00", "2026-11-30T10:00:00+08:00", 2599, "CNY", "now", "now"),
    )
    raise AssertionError("duplicate order was accepted")
except sqlite3.IntegrityError:
    pass

# Same order number on another platform is valid, including PDD.
db.execute(
    """INSERT INTO orders
       (platform, platform_order_id, status, created_at, source_updated_at, total_amount_minor,
        currency, created_at_utc, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    ("jd", "TB-1", "paid", "2026-11-30T10:00:00+08:00", "2026-11-30T10:00:00+08:00", 2599, "CNY", "now", "now"),
)
db.execute(
    """INSERT INTO orders
       (platform, platform_order_id, status, created_at, source_updated_at, total_amount_minor,
        currency, created_at_utc, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    ("pdd", "TB-1", "paid", "2026-11-30T10:00:00+08:00", "2026-11-30T10:00:00+08:00", 2599, "CNY", "now", "now"),
)

# No account identity, address, phone, or cookie columns are present.
order_columns = {row[1] for row in db.execute("PRAGMA table_info(orders)")}
item_columns = {row[1] for row in db.execute("PRAGMA table_info(order_items)")}
assert {"source_updated_at", "paid_amount_minor", "refund_amount_minor"}.issubset(order_columns)
for forbidden in {"cookie", "session", "phone", "address", "recipient", "password"}:
    assert forbidden not in order_columns
    assert forbidden not in item_columns

product_columns = {row[1] for row in db.execute("PRAGMA table_info(product_offers)")}
assert {"platform", "source_offer_id", "sku_signature", "price_minor", "shipping_minor", "price_evidence"}.issubset(product_columns)
for forbidden in {"cookie", "session", "phone", "address", "recipient", "password"}:
    assert forbidden not in product_columns

# Product offers are unique by platform + source offer ID, not by a globally reused ID.
db.execute(
    """INSERT INTO product_offers
       (platform, source_offer_id, title, condition, price_minor, price_kind, price_evidence,
        observed_at, created_at_utc, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    ("pdd", "SAME-ID", "Test product", "new", 1000, "listing", "search_snippet", "2026-12-03T00:00:00Z", "now", "now"),
)
db.execute(
    """INSERT INTO product_offers
       (platform, source_offer_id, title, condition, price_minor, price_kind, price_evidence,
        observed_at, created_at_utc, updated_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
    ("jd", "SAME-ID", "Test product", "new", 1000, "listing", "search_snippet", "2026-12-03T00:00:00Z", "now", "now"),
)

print("schema_test: PASS (orders, product catalog, unique keys, platform isolation, privacy columns)")