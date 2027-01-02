const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomInt, randomUUID } = require('node:crypto');

const productSaleUnitsInsert = (singleSale = false) => `
  INSERT INTO sale_product_units (sale_id, product_id, quantity)
  SELECT s.id, p.id, SUM(item.value ->> 'quantity')
  FROM sales s CROSS JOIN json_each(s.items_json) item
  JOIN products p ON CASE
    WHEN item.value ->> 'productId' IS NOT NULL THEN item.value ->> 'productId' = p.id
    WHEN item.value ->> 'catalogProductId' IS NOT NULL THEN item.value ->> 'catalogProductId' = p.id
    ELSE (item.value ->> 'code') COLLATE NOCASE IN (p.code, NULLIF(p.barcode, ''))
  END
  WHERE ${singleSale ? 's.id = ? AND ' : ''}s.canceled_at IS NULL AND s.deleted_at IS NULL
    AND COALESCE(item.value ->> 'bulkSale', 0) = 0
    AND (item.value ->> 'quantity') > 0
    AND NOT EXISTS (
      SELECT 1 FROM bulk_product_variants v
      WHERE v.product_code = p.code AND (
        (item.value ->> 'code') COLLATE NOCASE = NULLIF(v.barcode, '')
        OR ((item.value ->> 'code') COLLATE NOCASE = p.code
          AND (item.value ->> 'unit') COLLATE NOCASE = v.unit
          AND v.unit COLLATE NOCASE IS NOT p.unit)
      )
    )
  GROUP BY s.id, p.id
`;

function customerNumberGenerator(db) {
  const used = db.prepare('SELECT 1 FROM customers WHERE customer_number = ?');
  return () => {
    for (let attempt = 0; attempt < 64; attempt++) {
      const number = 'CL-' + String(randomInt(1_000_000)).padStart(6, '0');
      if (!used.get(number)) return number;
    }
    throw new Error('No se pudo generar un número de cliente disponible.');
  };
}

function kitBarcodeGenerator(db) {
  const used = db.prepare(`
    SELECT 1 FROM kits WHERE barcode = $barcode
    UNION ALL SELECT 1 FROM bulk_product_variants WHERE barcode COLLATE NOCASE = $barcode
    UNION ALL SELECT 1 FROM products WHERE code COLLATE NOCASE = $barcode OR
      secondary_code COLLATE NOCASE = $barcode OR barcode COLLATE NOCASE = $barcode
    LIMIT 1
  `);
  return () => {
    for (let attempt = 0; attempt < 32; attempt++) {
      const barcode = 'KIT' + String(randomInt(1_000_000_000)).padStart(9, '0');
      if (!used.get({ barcode })) return barcode;
    }
    throw new Error('No se pudo generar un código de barras para el kit.');
  };
}

const productFields = ['code', 'name'];

function productRevision(product) {
  return createHash('sha256').update(JSON.stringify(product)).digest('hex');
}

function isPrice(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validBulkProduct(input) {
  return input && typeof input.productCode === 'string' &&
    typeof input.unit === 'string' &&
    isPrice(input.unitPriceCents) && (input.granelName === undefined ||
      (typeof input.granelName === 'string' && input.granelName.trim().length <= 160)) &&
    (input.barcode === undefined || (typeof input.barcode === 'string' && input.barcode.trim().length <= 128));
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isPhoto(value) {
  return value === undefined || value === null || (
    typeof value === 'string' && value.length <= 2796240 &&
    /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

function importGroupResolver(entries, defaultAlias, create) {
  const exact = new Map();
  const normalized = new Map();
  const normalize = (name) => name.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ');
  for (const { id, name } of entries) {
    const key = name.toLowerCase();
    exact.set(key, id);
    const folded = normalize(key);
    normalized.set(folded, normalized.has(folded) ? null : id);
  }

  return (value) => {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    if (!name) return 1;
    const key = name.toLowerCase();
    const folded = normalize(key);
    if (exact.has(key)) return exact.get(key);
    if (folded === defaultAlias) return 1;
    if (normalized.has(folded)) return normalized.get(folded);

    const id = create(name);
    exact.set(key, id);
    normalized.set(folded, id);
    return id;
  };
}

function openCatalog(filename) {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version === 0) {
      db.exec(`
        CREATE TABLE products (
          code TEXT PRIMARY KEY,
          barcode TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          brand TEXT NOT NULL,
          category TEXT NOT NULL,
          size TEXT NOT NULL,
          price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
          image_key TEXT
        ) STRICT
      `);
      db.exec('PRAGMA user_version = 1');
    }
    if (version < 2) {
      db.exec(`
        ALTER TABLE products ADD COLUMN buy_price_cents INTEGER CHECK (buy_price_cents >= 0);
        ALTER TABLE products ADD COLUMN offer_price_cents INTEGER CHECK (offer_price_cents >= 0);
        PRAGMA user_version = 2;
      `);
    }
    if (version < 3) {
      db.exec(`
        ALTER TABLE products ADD COLUMN secondary_code TEXT;
        ALTER TABLE products ADD COLUMN description TEXT;
        CREATE UNIQUE INDEX products_secondary_code ON products (secondary_code);
        PRAGMA user_version = 3;
      `);
    }
    if (version < 4) {
      db.exec(`
        ALTER TABLE products ADD COLUMN barcode_format TEXT;
        PRAGMA user_version = 4;
      `);
    }
    if (version < 5) {
      db.exec(`
        CREATE TABLE brands (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0)
        ) STRICT;
        INSERT INTO brands (id, name) VALUES (1, 'Generic');
        INSERT OR IGNORE INTO brands (name)
          SELECT trim(brand) FROM products WHERE trim(brand) <> '' ORDER BY code;

        CREATE TABLE products_with_brand (
          code TEXT PRIMARY KEY,
          barcode TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          brand_id INTEGER NOT NULL DEFAULT 1 REFERENCES brands(id) ON DELETE RESTRICT,
          category TEXT NOT NULL,
          size TEXT NOT NULL,
          price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
          image_key TEXT,
          buy_price_cents INTEGER CHECK (buy_price_cents >= 0),
          offer_price_cents INTEGER CHECK (offer_price_cents >= 0),
          secondary_code TEXT,
          description TEXT,
          barcode_format TEXT
        ) STRICT;

        INSERT INTO products_with_brand
          (code, barcode, name, brand_id, category, size, price_cents, image_key,
           buy_price_cents, offer_price_cents, secondary_code, description, barcode_format)
        SELECT p.code, p.barcode, p.name, coalesce(b.id, 1), p.category, p.size, p.price_cents, p.image_key,
          p.buy_price_cents, p.offer_price_cents, p.secondary_code, p.description, p.barcode_format
        FROM products p LEFT JOIN brands b ON b.name = trim(p.brand);

        DROP TABLE products;
        ALTER TABLE products_with_brand RENAME TO products;
        CREATE UNIQUE INDEX products_secondary_code ON products (secondary_code);
        CREATE INDEX products_brand_id ON products (brand_id);
        PRAGMA user_version = 5;
      `);
    }
    if (version < 6) {
      db.exec('ALTER TABLE brands ADD COLUMN image_url TEXT; PRAGMA user_version = 6;');
    }
    if (version < 7) {
      db.exec(`
        CREATE TABLE categories (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0)
        ) STRICT;
        INSERT INTO categories (id, name) VALUES (1, 'Uncategorized');
        INSERT OR IGNORE INTO categories (name)
          SELECT trim(category) FROM products WHERE trim(category) <> '' ORDER BY code;

        CREATE TABLE products_with_category (
          code TEXT PRIMARY KEY,
          barcode TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          brand_id INTEGER NOT NULL DEFAULT 1 REFERENCES brands(id) ON DELETE RESTRICT,
          category_id INTEGER NOT NULL DEFAULT 1 REFERENCES categories(id) ON DELETE RESTRICT,
          size TEXT NOT NULL,
          price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
          image_key TEXT,
          buy_price_cents INTEGER CHECK (buy_price_cents >= 0),
          offer_price_cents INTEGER CHECK (offer_price_cents >= 0),
          secondary_code TEXT,
          description TEXT,
          barcode_format TEXT
        ) STRICT;
        INSERT INTO products_with_category
          (code, barcode, name, brand_id, category_id, size, price_cents, image_key,
           buy_price_cents, offer_price_cents, secondary_code, description, barcode_format)
        SELECT p.code, p.barcode, p.name, p.brand_id, coalesce(c.id, 1), p.size, p.price_cents, p.image_key,
          p.buy_price_cents, p.offer_price_cents, p.secondary_code, p.description, p.barcode_format
        FROM products p LEFT JOIN categories c ON c.name = trim(p.category);
        DROP TABLE products;
        ALTER TABLE products_with_category RENAME TO products;
        CREATE UNIQUE INDEX products_secondary_code ON products (secondary_code);
        CREATE INDEX products_brand_id ON products (brand_id);
        CREATE INDEX products_category_id ON products (category_id);
        PRAGMA user_version = 7;
      `);
    }
    if (version < 9) {
      db.exec(`
        CREATE TABLE products_with_optional_details (
          code TEXT PRIMARY KEY,
          barcode TEXT UNIQUE,
          name TEXT NOT NULL,
          brand_id INTEGER NOT NULL DEFAULT 1 REFERENCES brands(id) ON DELETE RESTRICT,
          category_id INTEGER NOT NULL DEFAULT 1 REFERENCES categories(id) ON DELETE RESTRICT,
          size TEXT,
          price_cents INTEGER CHECK (price_cents >= 0),
          image_key TEXT,
          buy_price_cents INTEGER CHECK (buy_price_cents >= 0),
          offer_price_cents INTEGER CHECK (offer_price_cents >= 0),
          secondary_code TEXT,
          description TEXT,
          barcode_format TEXT
        ) STRICT;
        INSERT INTO products_with_optional_details
          (code, barcode, name, brand_id, category_id, size, price_cents, image_key,
           buy_price_cents, offer_price_cents, secondary_code, description, barcode_format)
        SELECT code, barcode, name, brand_id, category_id, size, price_cents, image_key,
          buy_price_cents, offer_price_cents, secondary_code, description, barcode_format
        FROM products;
        DROP TABLE products;
        ALTER TABLE products_with_optional_details RENAME TO products;
        CREATE UNIQUE INDEX products_secondary_code ON products (secondary_code);
        CREATE INDEX products_brand_id ON products (brand_id);
        CREATE INDEX products_category_id ON products (category_id);
        PRAGMA user_version = 9;
      `);
    }
    if (version < 10) {
      db.exec('ALTER TABLE products ADD COLUMN item_code_missing INTEGER NOT NULL DEFAULT 0 CHECK (item_code_missing IN (0, 1)); PRAGMA user_version = 10;');
    }
    if (version < 11) {
      db.exec(`
        ALTER TABLE products ADD COLUMN offer_enabled INTEGER NOT NULL DEFAULT 0 CHECK (offer_enabled IN (0, 1));
        ALTER TABLE products ADD COLUMN offer_ends_on TEXT;
        PRAGMA user_version = 11;
      `);
    }
    if (version < 13) {
      db.exec(`
        DROP INDEX products_secondary_code;
        CREATE INDEX products_secondary_code ON products (secondary_code COLLATE NOCASE);
        PRAGMA user_version = 13;
      `);
    }
    if (version < 14) {
      db.exec('ALTER TABLE products ADD COLUMN stock INTEGER NOT NULL DEFAULT 0 CHECK (stock BETWEEN 0 AND 9007199254740991); PRAGMA user_version = 14;');
    }
    if (version < 15) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS quotations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL CHECK (length(trim(name)) > 0),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ) STRICT;
        PRAGMA user_version = 15;
      `);
    }
    if (version < 16) {
      db.exec(`
        ALTER TABLE products ADD COLUMN unit TEXT CHECK (unit IN ('bolsa', 'pieza', 'kilo', 'litro'));
        ALTER TABLE products ADD COLUMN content TEXT;
        PRAGMA user_version = 16;
      `);
    }
    if (version < 17) {
      db.exec(`
        CREATE TABLE quotation_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
          product_code TEXT REFERENCES products(code) ON UPDATE CASCADE ON DELETE SET NULL,
          item_code TEXT,
          product_name TEXT NOT NULL,
          unit TEXT,
          quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
          UNIQUE (quotation_id, product_code)
        ) STRICT;
        CREATE INDEX quotation_items_product ON quotation_items (product_code);
        PRAGMA user_version = 17;
      `);
    }
    if (version < 18) {
      db.exec(`
        CREATE TABLE business_info (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          name TEXT NOT NULL,
          address TEXT NOT NULL,
          phone TEXT NOT NULL,
          email TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 18;
      `);
    }
    if (version < 19) {
      if (!db.prepare('SELECT 1 FROM brands WHERE id <> 1 LIMIT 1').get()) {
        db.exec(`
          INSERT INTO brands (name) VALUES
            ('Truper'), ('Pretul'), ('Foset'), ('Volteck'), ('Fiero'), ('Hermex'), ('Klintek');
        `);
      }
      if (!db.prepare('SELECT 1 FROM categories WHERE id <> 1 LIMIT 1').get()) {
        db.exec(`
          INSERT INTO categories (name) VALUES
            ('Accesorios para auto'),
            ('Adhesivos, cintas y selladores'),
            ('Almacenamiento y organización'),
            ('Artículos de limpieza'),
            ('Artículos promocionales'),
            ('Bombas para agua'),
            ('Cerrajería'),
            ('Construcción y albañilería'),
            ('Cuerdas, cadenas y sujeción'),
            ('Electricidad'),
            ('Ferretería y herrajes'),
            ('Herramientas eléctricas e inalámbricas'),
            ('Herramientas manuales'),
            ('Herramientas neumáticas y compresores'),
            ('Iluminación'),
            ('Jardinería y agricultura'),
            ('Medición y nivelación'),
            ('Pintura'),
            ('Plomería'),
            ('Seguridad industrial'),
            ('Soldadura'),
            ('Tornillería y fijación');
        `);
      }
      db.exec('PRAGMA user_version = 19');
    }
    if (version < 20) {
      db.exec(`
        ALTER TABLE products ADD COLUMN unit_next TEXT CHECK (unit_next IN ('bolsa', 'pieza', 'kilo', 'litro', 'caja', 'metro'));
        UPDATE products SET unit_next = unit;
        ALTER TABLE products DROP COLUMN unit;
        ALTER TABLE products RENAME COLUMN unit_next TO unit;
        PRAGMA user_version = 20;
      `);
    }
    if (version < 21) {
      db.exec(`
        CREATE TABLE bulk_product_variants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          product_code TEXT NOT NULL REFERENCES products(code) ON UPDATE CASCADE ON DELETE CASCADE,
          unit TEXT NOT NULL CHECK (unit IN ('bolsa', 'pieza', 'kilo', 'litro', 'caja', 'metro')),
          unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents BETWEEN 0 AND 9007199254740991)
        ) STRICT;
        CREATE INDEX bulk_product_variants_product ON bulk_product_variants (product_code);
        PRAGMA user_version = 21;
      `);
    }
    if (version < 22) {
      db.exec('ALTER TABLE bulk_product_variants ADD COLUMN granel_name TEXT; PRAGMA user_version = 22;');
    }
    if (version < 23) {
      db.exec(`
        ALTER TABLE bulk_product_variants ADD COLUMN barcode TEXT;
        CREATE UNIQUE INDEX bulk_product_variants_barcode ON bulk_product_variants (barcode COLLATE NOCASE);
        PRAGMA user_version = 23;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS suppliers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0)
      ) STRICT;
    `);
    if (!db.prepare('PRAGMA table_info(quotations)').all().some(({ name }) => name === 'status')) {
      db.exec("ALTER TABLE quotations ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'canceled'))");
    }
    if (!db.prepare('PRAGMA table_info(quotations)').all().some(({ name }) => name === 'supplier_id')) {
      db.exec('ALTER TABLE quotations ADD COLUMN supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL');
    }
    if (!db.prepare('PRAGMA table_info(quotations)').all().some(({ name }) => name === 'use_supplier_catalog')) {
      db.exec('ALTER TABLE quotations ADD COLUMN use_supplier_catalog INTEGER NOT NULL DEFAULT 0 CHECK (use_supplier_catalog IN (0, 1))');
    }
    if (!db.prepare('PRAGMA table_info(quotation_items)').all().some(({ name }) => name === 'reviewed')) {
      db.exec('ALTER TABLE quotation_items ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1))');
    }
    if (!db.prepare('PRAGMA table_info(products)').all().some(({ name }) => name === 'variable_price')) {
      db.exec('ALTER TABLE products ADD COLUMN variable_price INTEGER NOT NULL DEFAULT 0 CHECK (variable_price IN (0, 1))');
    }
    if (!db.prepare('PRAGMA table_info(products)').all().some(({ name }) => name === 'id')) {
      db.exec(`
        ALTER TABLE products ADD COLUMN id TEXT;
        UPDATE products SET id = lower(hex(randomblob(16)));
        CREATE UNIQUE INDEX products_id ON products (id);
        CREATE TRIGGER assign_product_id AFTER INSERT ON products WHEN NEW.id IS NULL
        BEGIN
          UPDATE products SET id = lower(hex(randomblob(16))) WHERE code = NEW.code;
        END;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS supplier_products (
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        purchase_price_cents INTEGER CHECK (purchase_price_cents BETWEEN 0 AND 9007199254740991),
        PRIMARY KEY (supplier_id, product_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS supplier_products_product ON supplier_products (product_id);
    `);
    if (db.prepare('PRAGMA table_info(supplier_products)').all().some(
      ({ name, notnull }) => name === 'purchase_price_cents' && notnull
    )) {
      db.exec(`
        ALTER TABLE supplier_products RENAME TO supplier_products_previous;
        CREATE TABLE supplier_products (
          supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
          product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          purchase_price_cents INTEGER CHECK (purchase_price_cents BETWEEN 0 AND 9007199254740991),
          PRIMARY KEY (supplier_id, product_id)
        ) STRICT;
        INSERT INTO supplier_products SELECT supplier_id, product_id, purchase_price_cents FROM supplier_products_previous;
        DROP TABLE supplier_products_previous;
        CREATE INDEX supplier_products_product ON supplier_products (product_id);
      `);
    }
    if (!db.prepare('PRAGMA table_info(quotation_items)').all().some(({ name }) => name === 'product_id')) {
      db.exec(`
        ALTER TABLE quotation_items RENAME TO quotation_items_previous;
        CREATE TABLE quotation_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
          product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
          item_code TEXT,
          product_name TEXT,
          unit TEXT,
          quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
          reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
          UNIQUE (quotation_id, product_id)
        ) STRICT;
        INSERT INTO quotation_items (id, quotation_id, product_id, item_code, product_name, unit, quantity, reviewed)
        SELECT qi.id, qi.quotation_id, p.id,
          CASE WHEN p.id IS NULL THEN qi.item_code END,
          CASE WHEN p.id IS NULL THEN qi.product_name END,
          CASE WHEN p.id IS NULL THEN qi.unit END,
          qi.quantity, qi.reviewed
        FROM quotation_items_previous qi LEFT JOIN products p ON p.code = qi.product_code;
        DROP TABLE quotation_items_previous;
        CREATE INDEX quotation_items_product ON quotation_items (product_id);
        CREATE TRIGGER preserve_deleted_quotation_product BEFORE DELETE ON products
        BEGIN
          UPDATE quotation_items
          SET item_code = CASE WHEN OLD.item_code_missing = 0 THEN OLD.code END,
              product_name = OLD.name, unit = OLD.unit
          WHERE product_id = OLD.id;
        END;
      `);
    }
    if (!db.prepare('PRAGMA table_info(quotation_items)').all().some(({ name }) => name === 'manual')) {
      db.exec('ALTER TABLE quotation_items ADD COLUMN manual INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0, 1))');
    }
    if (!db.prepare('PRAGMA table_info(quotation_items)').all().some(({ name }) => name === 'manual_brand_id')) {
      db.exec('ALTER TABLE quotation_items ADD COLUMN manual_brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL');
    }
    if (!db.prepare('PRAGMA table_info(quotation_items)').all().some(({ name }) => name === 'manual_cost_cents')) {
      db.exec('ALTER TABLE quotation_items ADD COLUMN manual_cost_cents INTEGER CHECK (manual_cost_cents BETWEEN 0 AND 9007199254740991)');
    }
    if (version < 24) {
      db.exec(`
        CREATE TABLE sales (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
          item_count INTEGER NOT NULL CHECK (item_count > 0),
          items_json TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 24;
      `);
    }
    if (version < 25) {
      db.exec('ALTER TABLE sales ADD COLUMN ticket_business_json TEXT; PRAGMA user_version = 25;');
    }
    if (version < 26) {
      db.exec('ALTER TABLE sales ADD COLUMN ticket_pdf_base64 TEXT; PRAGMA user_version = 26;');
    }
    if (version < 27) {
      db.exec(`ALTER TABLE sales ADD COLUMN payment_method TEXT CHECK (payment_method IN ('cash', 'card')); PRAGMA user_version = 27;`);
    }
    if (version < 28) {
      db.exec('ALTER TABLE sales ADD COLUMN canceled_at TEXT; PRAGMA user_version = 28;');
    }
    if (version < 29) {
      db.exec(`
        ALTER TABLE sales RENAME COLUMN payment_method TO previous_payment_method;
        ALTER TABLE sales ADD COLUMN payment_method TEXT CHECK (payment_method IN ('cash', 'card', 'transfer'));
        UPDATE sales SET payment_method = previous_payment_method;
        ALTER TABLE sales DROP COLUMN previous_payment_method;
        PRAGMA user_version = 29;
      `);
    }
    if (version < 30) {
      db.exec(`
        CREATE TABLE card_charge_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          name TEXT NOT NULL,
          basis_points INTEGER NOT NULL CHECK (basis_points BETWEEN 1 AND 10000),
          payer TEXT NOT NULL CHECK (payer IN ('customer', 'business'))
        ) STRICT;
        ALTER TABLE sales ADD COLUMN card_charge_json TEXT;
        PRAGMA user_version = 30;
      `);
    }
    if (!db.prepare('PRAGMA table_info(business_info)').all().some(({ name }) => name === 'short_description')) {
      db.exec("ALTER TABLE business_info ADD COLUMN short_description TEXT NOT NULL DEFAULT ''");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS kits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS kit_products (
        kit_id INTEGER NOT NULL REFERENCES kits(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
        PRIMARY KEY (kit_id, product_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kit_products_product ON kit_products (product_id);
    `);
    db.exec(`CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE,
      basis_points INTEGER NOT NULL CHECK (basis_points BETWEEN 1 AND 10000),
      stackable INTEGER NOT NULL CHECK (stackable IN (0, 1))
    ) STRICT`);
    const couponFields = db.prepare('PRAGMA table_info(coupons)').all();
    if (!couponFields.some(({ name }) => name === 'usage_limit')) {
      db.exec('ALTER TABLE coupons ADD COLUMN usage_limit INTEGER CHECK (usage_limit > 0)');
    }
    if (!couponFields.some(({ name }) => name === 'expires_on')) {
      db.exec('ALTER TABLE coupons ADD COLUMN expires_on TEXT');
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'coupons_json')) {
      db.exec('ALTER TABLE sales ADD COLUMN coupons_json TEXT');
    }
    if (!db.prepare('PRAGMA table_info(kits)').all().some(({ name }) => name === 'coupon_id')) {
      db.exec('ALTER TABLE kits ADD COLUMN coupon_id INTEGER REFERENCES coupons(id) ON DELETE SET NULL');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS barcode_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      prefix TEXT NOT NULL,
      digit_count INTEGER NOT NULL CHECK (digit_count BETWEEN 4 AND 12)
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(kits)').all().some(({ name }) => name === 'barcode')) {
      db.exec('ALTER TABLE kits ADD COLUMN barcode TEXT COLLATE NOCASE');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS kits_barcode ON kits (barcode)');
    const kitsWithoutBarcode = db.prepare('SELECT id FROM kits WHERE barcode IS NULL').all();
    if (kitsWithoutBarcode.length) {
      const generateBarcode = kitBarcodeGenerator(db);
      const backfill = db.prepare('UPDATE kits SET barcode = ? WHERE id = ?');
      for (const { id } of kitsWithoutBarcode) backfill.run(generateBarcode(), id);
    }
    const manualPriceWasRequired = db.prepare('PRAGMA table_info(kit_manual_products)').all()
      .some(({ name, notnull }) => name === 'price_cents' && notnull);
    if (manualPriceWasRequired) db.exec('ALTER TABLE kit_manual_products RENAME TO kit_manual_products_legacy');
    db.exec(`
      CREATE TABLE IF NOT EXISTS kit_manual_products (
        id TEXT PRIMARY KEY,
        kit_id INTEGER NOT NULL REFERENCES kits(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        item_code TEXT,
        unit TEXT CHECK (unit IN ('bolsa', 'pieza', 'kilo', 'litro', 'caja', 'metro')),
        quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
        price_cents INTEGER CHECK (price_cents BETWEEN 0 AND 9007199254740991)
      ) STRICT;
    `);
    if (manualPriceWasRequired) {
      db.exec(`
        INSERT INTO kit_manual_products (id, kit_id, name, item_code, unit, quantity, price_cents)
        SELECT id, kit_id, name, item_code, unit, quantity, price_cents FROM kit_manual_products_legacy;
        DROP TABLE kit_manual_products_legacy;
      `);
    }
    db.exec('CREATE INDEX IF NOT EXISTS kit_manual_products_kit ON kit_manual_products (kit_id)');
    db.exec(`
      CREATE TABLE IF NOT EXISTS kit_bulk_products (
        kit_id INTEGER NOT NULL REFERENCES kits(id) ON DELETE CASCADE,
        variant_id INTEGER NOT NULL REFERENCES bulk_product_variants(id) ON DELETE CASCADE,
        quantity_milli INTEGER NOT NULL CHECK (quantity_milli BETWEEN 1 AND 9007199254740991),
        PRIMARY KEY (kit_id, variant_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS kit_bulk_products_variant ON kit_bulk_products (variant_id);
    `);
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'deleted_at')) {
      db.exec('ALTER TABLE sales ADD COLUMN deleted_at TEXT');
    }
    if (!db.prepare('PRAGMA table_info(business_info)').all().some(({ name }) => name === 'ticket_message')) {
      db.exec("ALTER TABLE business_info ADD COLUMN ticket_message TEXT NOT NULL DEFAULT ''");
    }
    if (!db.prepare('PRAGMA table_info(business_info)').all().some(({ name }) => name === 'ticket_message_expires_on')) {
      db.exec("ALTER TABLE business_info ADD COLUMN ticket_message_expires_on TEXT NOT NULL DEFAULT ''");
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'commission_cents')) {
      db.exec('ALTER TABLE sales ADD COLUMN commission_cents INTEGER CHECK (commission_cents >= 0)');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS sale_commissions (
      sale_id INTEGER PRIMARY KEY REFERENCES sales(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'confirmed', 'paid')),
      paid_at TEXT
    ) STRICT;
    INSERT OR IGNORE INTO sale_commissions (sale_id, amount_cents)
      SELECT id, commission_cents FROM sales WHERE commission_cents > 0;`);
    if (!db.prepare('PRAGMA table_info(sale_commissions)').all().some(({ name }) => name === 'payment_method')) {
      db.exec("ALTER TABLE sale_commissions ADD COLUMN payment_method TEXT CHECK (payment_method IN ('cash', 'card', 'transfer'))");
    }
    db.exec(`CREATE TABLE IF NOT EXISTS commission_payment_receipts (
      id INTEGER PRIMARY KEY,
      pdf_base64 TEXT NOT NULL
    ) STRICT`);
    if (!db.prepare('PRAGMA table_info(sale_commissions)').all().some(({ name }) => name === 'payment_requested_at')) {
      db.exec('ALTER TABLE sale_commissions ADD COLUMN payment_requested_at TEXT');
    }
    if (!db.prepare('PRAGMA table_info(sale_commissions)').all().some(({ name }) => name === 'payment_receipt_id')) {
      db.exec('ALTER TABLE sale_commissions ADD COLUMN payment_receipt_id INTEGER REFERENCES commission_payment_receipts(id)');
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'recorded_by')) {
      db.exec('ALTER TABLE sales ADD COLUMN recorded_by TEXT');
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'payments_json')) {
      db.exec('ALTER TABLE sales ADD COLUMN payments_json TEXT');
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'cash_received_cents')) {
      db.exec('ALTER TABLE sales ADD COLUMN cash_received_cents INTEGER CHECK (cash_received_cents >= 0)');
    }
    if (!db.prepare('PRAGMA table_info(business_info)').all().some(({ name }) => name === 'ticket_message_style')) {
      db.exec("ALTER TABLE business_info ADD COLUMN ticket_message_style TEXT NOT NULL DEFAULT 'normal'");
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'product_units'").get()) {
      const preserveQuotationProduct = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'preserve_deleted_quotation_product'").get();
      db.exec(`
        CREATE TABLE product_units (name TEXT PRIMARY KEY) STRICT;
        INSERT INTO product_units VALUES ('bolsa'), ('pieza'), ('kilo'), ('litro'), ('caja'), ('metro');
        DROP TRIGGER preserve_deleted_quotation_product;
      `);
      for (const table of ['products', 'bulk_product_variants', 'kit_manual_products']) {
        const definition = table === 'bulk_product_variants' ? "TEXT NOT NULL DEFAULT ''" : 'TEXT';
        db.exec(`
          ALTER TABLE ${table} ADD COLUMN unit_next ${definition};
          UPDATE ${table} SET unit_next = unit;
          ALTER TABLE ${table} DROP COLUMN unit;
          ALTER TABLE ${table} RENAME COLUMN unit_next TO unit;
        `);
      }
      db.exec(preserveQuotationProduct.sql);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS purchases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        quotation_id INTEGER NOT NULL UNIQUE,
        quotation_name TEXT NOT NULL,
        supplier_id INTEGER,
        supplier_name TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'received', 'canceled')),
        revision INTEGER NOT NULL DEFAULT 0,
        items_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS purchase_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchase_id INTEGER NOT NULL REFERENCES purchases(id),
        request_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'transfer')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(purchase_id, request_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS purchase_payments_purchase ON purchase_payments(purchase_id, id);
    `);
    if (!db.prepare('PRAGMA table_info(purchases)').all().some(({ name }) => name === 'order_number')) {
      db.exec(`
        ALTER TABLE purchases ADD COLUMN order_number TEXT;
        CREATE UNIQUE INDEX purchases_order_number ON purchases (order_number COLLATE NOCASE);
      `);
    }
    if (!db.prepare('PRAGMA table_info(purchase_payments)').all().some(({ name }) => name === 'evidence_base64')) {
      db.exec('ALTER TABLE purchase_payments ADD COLUMN evidence_base64 TEXT');
    }
    if (db.prepare('PRAGMA table_info(purchases)').all().some(({ name, notnull }) =>
      (name === 'supplier_id' || name === 'supplier_name') && notnull)) {
      // Rebuild the parent and its payment table together so foreign keys remain valid.
      db.exec(`
        CREATE TABLE purchases_optional_supplier (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          quotation_id INTEGER NOT NULL UNIQUE,
          quotation_name TEXT NOT NULL,
          supplier_id INTEGER,
          supplier_name TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'received', 'canceled')),
          revision INTEGER NOT NULL DEFAULT 0,
          items_json TEXT NOT NULL,
          order_number TEXT
        ) STRICT;
        CREATE TABLE purchase_payments_optional_supplier (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          purchase_id INTEGER NOT NULL REFERENCES purchases_optional_supplier(id),
          request_id TEXT NOT NULL,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'transfer')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          evidence_base64 TEXT,
          UNIQUE(purchase_id, request_id)
        ) STRICT;
        INSERT INTO purchases_optional_supplier
          SELECT id, quotation_id, quotation_name, supplier_id, supplier_name, created_at, status, revision, items_json, order_number FROM purchases;
        INSERT INTO purchase_payments_optional_supplier
          SELECT id, purchase_id, request_id, amount_cents, method, created_at, evidence_base64 FROM purchase_payments;
        DROP TABLE purchase_payments;
        DROP TABLE purchases;
        ALTER TABLE purchases_optional_supplier RENAME TO purchases;
        ALTER TABLE purchase_payments_optional_supplier RENAME TO purchase_payments;
        CREATE UNIQUE INDEX purchases_order_number ON purchases (order_number COLLATE NOCASE);
        CREATE INDEX purchase_payments_purchase ON purchase_payments(purchase_id, id);
      `);
    }
    if (!db.prepare('PRAGMA table_info(products)').all().some(({ name }) => name === 'units_sold')) {
      db.exec(`
        ALTER TABLE products ADD COLUMN units_sold REAL NOT NULL DEFAULT 0 CHECK (units_sold >= 0);
        CREATE TABLE sale_product_units (
          sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
          product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          quantity REAL NOT NULL CHECK (quantity > 0),
          PRIMARY KEY (sale_id, product_id)
        ) STRICT;

        CREATE TRIGGER add_product_units_sold AFTER INSERT ON sale_product_units
        BEGIN
          UPDATE products SET units_sold = units_sold + NEW.quantity WHERE id = NEW.product_id;
        END;

        CREATE TRIGGER reverse_product_units_sold AFTER UPDATE OF canceled_at, deleted_at ON sales
        WHEN OLD.canceled_at IS NULL AND OLD.deleted_at IS NULL
          AND (NEW.canceled_at IS NOT NULL OR NEW.deleted_at IS NOT NULL)
        BEGIN
          UPDATE products
          SET units_sold = MAX(0, units_sold - (
            SELECT quantity FROM sale_product_units WHERE sale_id = NEW.id AND product_id = products.id
          ))
          WHERE id IN (SELECT product_id FROM sale_product_units WHERE sale_id = NEW.id);
        END;
      `);
      db.exec(productSaleUnitsInsert());
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'seller_name')) {
      db.exec('ALTER TABLE sales ADD COLUMN seller_name TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        pricing TEXT NOT NULL CHECK (pricing IN ('none', 'cost', 'discount')),
        basis_points INTEGER NOT NULL CHECK (basis_points BETWEEN 0 AND 10000),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
      ) STRICT;
    `);
    if (!db.prepare('PRAGMA table_info(customers)').all().some(({ name }) => name === 'customer_number')) {
      db.exec('ALTER TABLE customers ADD COLUMN customer_number TEXT');
      db.exec('CREATE UNIQUE INDEX customers_number ON customers (customer_number)');
      const next = customerNumberGenerator(db);
      const assign = db.prepare('UPDATE customers SET customer_number = ? WHERE id = ?');
      for (const { id } of db.prepare('SELECT id FROM customers').all()) assign.run(next(), id);
    }
    const customerSchema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'customers'").get().sql;
    if (!customerSchema.includes("'none'")) {
      db.exec(`
        CREATE TABLE customers_with_no_tariff (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL COLLATE NOCASE UNIQUE,
          pricing TEXT NOT NULL CHECK (pricing IN ('none', 'cost', 'discount')),
          basis_points INTEGER NOT NULL CHECK (basis_points BETWEEN 0 AND 10000),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          customer_number TEXT
        ) STRICT;
        INSERT INTO customers_with_no_tariff (id, name, pricing, basis_points, active, customer_number)
          SELECT id, name, pricing, basis_points, active, customer_number FROM customers;
        DROP TABLE customers;
        ALTER TABLE customers_with_no_tariff RENAME TO customers;
        CREATE UNIQUE INDEX customers_number ON customers (customer_number);
      `);
    }
    if (!db.prepare('PRAGMA table_info(sales)').all().some(({ name }) => name === 'customer_json')) {
      db.exec('ALTER TABLE sales ADD COLUMN customer_json TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS purchase_cost_card_charge_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      basis_points INTEGER NOT NULL CHECK (basis_points BETWEEN 0 AND 10000)
    ) STRICT`);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }

  const couponColumns = 'id, code, basis_points AS basisPoints, stackable, usage_limit AS usageLimit, expires_on AS expiresOn';
  const listCoupons = db.prepare('SELECT ' + couponColumns + ' FROM coupons ORDER BY code');
  const getCoupon = db.prepare('SELECT ' + couponColumns + ' FROM coupons WHERE id = ?');
  const insertCoupon = db.prepare('INSERT INTO coupons (code, basis_points, stackable, usage_limit, expires_on) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code) DO NOTHING');
  const updateCouponLimits = db.prepare('UPDATE coupons SET usage_limit = ?, expires_on = ? WHERE id = ?');
  const couponUsage = db.prepare(`
    SELECT json_extract(entry.value, '$.id') AS id, COUNT(DISTINCT sales.id) AS uses
    FROM sales, json_each(sales.coupons_json) AS entry GROUP BY json_extract(entry.value, '$.id')
  `);
  const countCouponUses = db.prepare(`
    SELECT COUNT(DISTINCT sales.id) AS uses FROM sales, json_each(sales.coupons_json) AS entry
    WHERE json_extract(entry.value, '$.id') = ?
  `);
  const couponDayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' });

  function validCouponLimits(limit, date) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) return false;
    return date === null || validCalendarDate(date);
  }

  function validCalendarDate(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const time = new Date(date + 'T00:00:00Z');
    return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === date;
  }

  function couponAvailability(coupon, uses, today) {
    if (coupon.expiresOn && coupon.expiresOn < today) return 'expired';
    if (coupon.usageLimit !== null && uses >= coupon.usageLimit) return 'exhausted';
    return 'available';
  }

  const removeCoupon = db.prepare('DELETE FROM coupons WHERE id = ?');
  const getBusinessInfo = db.prepare('SELECT name, address, phone, email, short_description AS shortDescription, ticket_message AS ticketMessage, ticket_message_expires_on AS ticketMessageExpiresOn, ticket_message_style AS ticketMessageStyle FROM business_info WHERE id = 1');
  const saveBusinessInfo = db.prepare(`
    INSERT INTO business_info (id, name, address, phone, email, short_description, ticket_message, ticket_message_expires_on, ticket_message_style)
    VALUES (1, ?, ?, ?, ?, COALESCE(?, (SELECT short_description FROM business_info WHERE id = 1), ''),
      COALESCE(?, (SELECT ticket_message FROM business_info WHERE id = 1), ''),
      COALESCE(?, (SELECT ticket_message_expires_on FROM business_info WHERE id = 1), ''),
      COALESCE(?, (SELECT ticket_message_style FROM business_info WHERE id = 1), 'normal'))
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, address = excluded.address, phone = excluded.phone, email = excluded.email, short_description = excluded.short_description, ticket_message = excluded.ticket_message,
      ticket_message_expires_on = excluded.ticket_message_expires_on,
      ticket_message_style = excluded.ticket_message_style
  `);

  const bulkProductColumns = `
    SELECT v.id, v.product_code AS productCode,
      CASE WHEN p.item_code_missing = 0 THEN p.code END AS itemCode, p.name,
      v.unit, v.unit_price_cents AS unitPriceCents, v.granel_name AS granelName, v.barcode, p.variable_price AS variablePrice
    FROM bulk_product_variants v JOIN products p ON p.code = v.product_code
  `;
  const listBulkProducts = db.prepare(bulkProductColumns + ' ORDER BY v.id DESC');
  const listBulkProductsForCode = db.prepare(bulkProductColumns + ' WHERE v.product_code = ? ORDER BY v.id DESC');
  const findBulkProductByBarcode = db.prepare(bulkProductColumns + ' WHERE v.barcode COLLATE NOCASE = ?');
  const getBulkProduct = db.prepare(bulkProductColumns + ' WHERE v.id = ?');
  const insertBulkProduct = db.prepare(`
    INSERT INTO bulk_product_variants (product_code, unit, unit_price_cents, granel_name, barcode)
    SELECT code, ?, ?, ?, ? FROM products WHERE code = ? RETURNING id
  `);

  const updateBulkProduct = db.prepare(`
    UPDATE bulk_product_variants SET product_code = :productCode, unit = :unit, unit_price_cents = :unitPriceCents,
      granel_name = CASE WHEN :setGranelName THEN :granelName ELSE granel_name END,
      barcode = CASE WHEN :setBarcode THEN :barcode ELSE barcode END
    WHERE id = :id AND EXISTS (SELECT 1 FROM products WHERE code = :productCode)
    RETURNING id
  `);
  const bulkBarcodeOwner = db.prepare('SELECT id FROM bulk_product_variants WHERE barcode COLLATE NOCASE = ?');
  const removeBulkProduct = db.prepare('DELETE FROM bulk_product_variants WHERE id = ?');

  const listSupplierProducts = db.prepare(`
    SELECT p.id AS productId, CASE WHEN p.item_code_missing = 0 THEN p.code END AS itemCode,
      p.name, b.name AS brand, sp.purchase_price_cents AS purchasePriceCents
    FROM supplier_products sp JOIN products p ON p.id = sp.product_id JOIN brands b ON b.id = p.brand_id
    WHERE sp.supplier_id = ? ORDER BY p.name COLLATE NOCASE, p.code
  `);
  const addSupplierProduct = db.prepare(`
    INSERT INTO supplier_products (supplier_id, product_id, purchase_price_cents)
    SELECT s.id, p.id, ? FROM suppliers s CROSS JOIN products p WHERE s.id = ? AND p.id = ?
    ON CONFLICT (supplier_id, product_id) DO NOTHING
  `);
  const addSupplierProductFromCatalog = db.prepare(`
    INSERT INTO supplier_products (supplier_id, product_id, purchase_price_cents)
    SELECT ?, id, buy_price_cents FROM products WHERE id = ?
    ON CONFLICT (supplier_id, product_id) DO NOTHING
  `);
  const supplierProductExists = db.prepare('SELECT 1 FROM supplier_products WHERE supplier_id = ? AND product_id = ?');
  const copySupplierPurchasePrices = db.prepare(`
    UPDATE supplier_products AS sp
    SET purchase_price_cents = p.buy_price_cents
    FROM products p
    WHERE sp.supplier_id = ?1 AND p.id = sp.product_id AND p.buy_price_cents IS NOT NULL
      AND (?2 IS NULL OR sp.product_id IN (SELECT value FROM json_each(?2)))
  `);
  const copyProductPurchasePrice = db.prepare(`
    UPDATE supplier_products AS sp
    SET purchase_price_cents = p.buy_price_cents
    FROM products p
    WHERE sp.supplier_id = ? AND sp.product_id = ? AND p.id = sp.product_id
      AND p.buy_price_cents IS NOT NULL
    RETURNING purchase_price_cents AS purchasePriceCents
  `);
  const updateSupplierProduct = db.prepare(
    'UPDATE supplier_products SET purchase_price_cents = ? WHERE supplier_id = ? AND product_id = ?');
  const deleteSupplierProduct = db.prepare('DELETE FROM supplier_products WHERE supplier_id = ? AND product_id = ?');

  function netSaleAmounts(lines, coupons, subtotal) {
    let total = subtotal;
    let excludedCents = 0;
    const discountRate = Math.min(10000, coupons.reduce((sum, coupon) => sum + (coupon.kitId === undefined ? coupon.basisPoints : 0), 0));
    let eligibleSubtotal = 0;
    let appliedDiscount = 0;
    const lineTotals = lines.map((line) => {
      if (line.variablePrice) {
        excludedCents += line.totalCents;
        return line.totalCents;
      }
      const coupon = coupons.find(({ kitId }) => kitId !== undefined && kitId === line.kitId);
      const kitDiscount = coupon ? Number((BigInt(line.totalCents) * BigInt(coupon.basisPoints) + 5000n) / 10000n) : 0;
      const afterKit = line.totalCents - kitDiscount;
      eligibleSubtotal += afterKit;
      const discount = Number((BigInt(eligibleSubtotal) * BigInt(discountRate) + 5000n) / 10000n);
      const lineDiscount = kitDiscount + discount - appliedDiscount;
      appliedDiscount = discount;
      total -= lineDiscount;
      return line.totalCents - lineDiscount;
    });
    return { total, excludedCents, lineTotals };
  }

  const getCardCharge = db.prepare("SELECT name, basis_points AS basisPoints, 'business' AS payer FROM card_charge_settings WHERE id = 1");
  const saveCardCharge = db.prepare(`
    INSERT INTO card_charge_settings (id, name, basis_points, payer) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, basis_points = excluded.basis_points, payer = excluded.payer
  `);
  const purchaseCostCardRate = db.prepare('SELECT basis_points AS rate FROM purchase_cost_card_charge_settings WHERE id = 1');
  const savePurchaseCostCardRate = db.prepare(`INSERT INTO purchase_cost_card_charge_settings (id, basis_points) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET basis_points = excluded.basis_points`);
  const removeCardCharge = db.prepare('DELETE FROM card_charge_settings WHERE id = 1');

  const listSales = db.prepare(`
    SELECT sales.id, sales.request_id AS requestId, created_at AS createdAt, total_cents AS totalCents, item_count AS itemCount,
      canceled_at AS canceledAt, sales.payment_method AS paymentMethod, items_json AS itemsJson,
      card_charge_json AS chargeJson, coupons_json AS couponsJson, payments_json AS paymentsJson,
      recorded_by AS recordedBy, sale_commissions.amount_cents AS commissionCents, sale_commissions.status AS commissionStatus,
      sale_commissions.payment_method AS commissionPaymentMethod,
      sale_commissions.payment_requested_at AS commissionRequestedAt,
      sale_commissions.payment_receipt_id AS commissionReceiptId, sales.seller_name AS sellerName, customer_json AS customerJson
    FROM sales LEFT JOIN sale_commissions ON sale_commissions.sale_id = sales.id AND sale_commissions.amount_cents > 0
    WHERE deleted_at IS NULL ORDER BY sales.id DESC
  `);
  const insertSaleCommission = db.prepare('INSERT INTO sale_commissions (sale_id, amount_cents) VALUES (?, ?)');
  const pendingSaleCommissions = db.prepare(`
    SELECT sales.id, sales.created_at AS createdAt FROM sale_commissions
    JOIN sales ON sales.id = sale_commissions.sale_id
    WHERE status = 'waiting' AND amount_cents > 0 AND deleted_at IS NULL AND canceled_at IS NULL
  `);
  const confirmSaleCommission = db.prepare("UPDATE sale_commissions SET status = 'confirmed' WHERE sale_id = ? AND status = 'waiting'");
  const requestCommissionPayment = db.prepare(`
    WITH eligible AS MATERIALIZED (
      SELECT sale_id FROM sale_commissions JOIN sales ON sales.id = sale_id
      WHERE sale_id IN (SELECT value FROM json_each(?)) AND recorded_by = ? COLLATE NOCASE
        AND status = 'confirmed' AND amount_cents > 0 AND canceled_at IS NULL AND deleted_at IS NULL
    )
    UPDATE sale_commissions
    SET payment_requested_at = COALESCE(payment_requested_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    WHERE sale_id IN (SELECT sale_id FROM eligible) AND (SELECT count(*) FROM eligible) = ?
  `);
  const paySaleCommissions = db.prepare(`
    WITH eligible AS MATERIALIZED (
      SELECT sale_id FROM sale_commissions JOIN sales ON sales.id = sale_id
      WHERE sale_id IN (SELECT value FROM json_each(?))
        AND sale_commissions.status = 'confirmed' AND amount_cents > 0 AND payment_requested_at IS NOT NULL
        AND canceled_at IS NULL AND deleted_at IS NULL
    )
    UPDATE sale_commissions SET status = 'paid', payment_method = ?, paid_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE sale_id IN (SELECT sale_id FROM eligible) AND (SELECT count(*) FROM eligible) = ?
  `);
  const insertCommissionReceipt = db.prepare('INSERT INTO commission_payment_receipts (pdf_base64) VALUES (?) RETURNING id');
  const commissionReceipt = db.prepare('SELECT pdf_base64 AS pdfBase64 FROM commission_payment_receipts WHERE id = ?');
  const listCommissionPayments = db.prepare(`
    SELECT c.payment_receipt_id AS id, c.paid_at AS paidAt, c.payment_method AS method,
      c.amount_cents AS amountCents, s.request_id AS requestId, s.recorded_by AS username
    FROM sale_commissions c JOIN sales s ON s.id = c.sale_id
    WHERE c.payment_receipt_id IS NOT NULL
    ORDER BY c.payment_receipt_id DESC, s.id
  `);
  const attachCommissionReceipt = db.prepare(`
    UPDATE sale_commissions SET payment_receipt_id = ? WHERE sale_id IN (SELECT value FROM json_each(?))
  `);
  const commissionOwners = db.prepare(`
    SELECT DISTINCT recorded_by AS username FROM sales WHERE id IN (SELECT value FROM json_each(?))
  `);
  const saleRequest = db.prepare('SELECT request_id AS requestId, created_at AS createdAt FROM sales WHERE id = ? AND deleted_at IS NULL');
  const saleDay = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const saleCancellationDays = 15;
  function confirmMatureCommissions() {
    const today = Date.parse(saleDay.format(new Date()));
    for (const { id, createdAt } of pendingSaleCommissions.all()) {
      const created = Date.parse(createdAt);
      if (Number.isFinite(created) && today - Date.parse(saleDay.format(created)) > saleCancellationDays * 86_400_000) {
        confirmSaleCommission.run(id);
      }
    }
  }
  const saleFolio = (requestId) => createHash('sha256').update(requestId).digest('hex').slice(0, 12).toUpperCase();
  const cancelSale = db.prepare(`
    UPDATE sales SET canceled_at = coalesce(canceled_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    WHERE id = ? AND deleted_at IS NULL RETURNING canceled_at AS canceledAt
  `);
  const deleteSale = db.prepare(`
    UPDATE sales SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND deleted_at IS NULL
  `);
  const nextCustomerNumber = customerNumberGenerator(db);
  const customers = db.prepare('SELECT id, name, pricing, basis_points AS basisPoints, active, customer_number AS customerNumber FROM customers ORDER BY name');
  const customerById = db.prepare('SELECT id, name, pricing, basis_points AS basisPoints, active, customer_number AS customerNumber FROM customers WHERE id = ?');
  const customerByName = db.prepare('SELECT id FROM customers WHERE name = ?');
  const insertCustomer = db.prepare('INSERT INTO customers (name, pricing, basis_points, active, customer_number) VALUES (?, ?, ?, ?, ?)');
  const updateCustomer = db.prepare('UPDATE customers SET name = ?, pricing = ?, basis_points = ?, active = ? WHERE id = ?');
  const customerCatalogPrice = db.prepare(`
    SELECT buy_price_cents AS buyPrice, variable_price AS protected, price_cents AS salePrice
    FROM products WHERE id = ?
  `);
  function customerPrices(customer, items) {
    return items.map((item) => {
      if (!item || !isPrice(item.baseCents ?? item.cents)) return null;
      const base = item.baseCents ?? item.cents;
      if (customer.pricing === 'none') return base;
      const id = item.productId;
      const product = typeof id === 'string' && !id.startsWith('bulk:') && !id.startsWith('manual:')
        ? customerCatalogPrice.get(id) : null;
      if (product?.protected || item.variablePrice) return product ? product.salePrice : base;
      if (customer.pricing === 'cost') return product?.buyPrice ?? null;
      const price = product ? product.salePrice : base;
      return price === null ? null : price - Number((BigInt(price) * BigInt(customer.basisPoints) + 5000n) / 10000n);
    });
  }
  const insertSale = db.prepare(`
    INSERT INTO sales (request_id, total_cents, item_count, items_json, ticket_business_json, ticket_pdf_base64, payment_method, card_charge_json, coupons_json, cash_received_cents, payments_json, recorded_by, commission_cents, seller_name, customer_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO NOTHING
  `);
  const getSaleTicket = db.prepare(`
    SELECT id, request_id AS requestId, created_at AS createdAt, items_json AS itemsJson, ticket_business_json AS businessJson, ticket_pdf_base64 AS pdfBase64, payment_method AS paymentMethod, card_charge_json AS chargeJson, coupons_json AS couponsJson, cash_received_cents AS cashReceivedCents, payments_json AS paymentsJson, recorded_by AS recordedBy, commission_cents AS commissionCents, seller_name AS sellerName
    FROM sales WHERE id = ? AND deleted_at IS NULL
  `);
  const saleProductById = db.prepare('SELECT id, variable_price AS variablePrice, price_cents AS priceCents FROM products WHERE id = ?');
  const saleProductByCode = db.prepare(`
    SELECT id, variable_price AS variablePrice FROM products
    WHERE code = ? COLLATE NOCASE OR barcode = ? COLLATE NOCASE OR secondary_code = ? COLLATE NOCASE
  `);
  const saleBulkById = db.prepare(`
    SELECT p.variable_price AS variablePrice FROM bulk_product_variants v JOIN products p ON p.code = v.product_code
    WHERE v.id = ?
  `);
  const saleBulkByBarcode = db.prepare(`
    SELECT p.variable_price AS variablePrice FROM bulk_product_variants v JOIN products p ON p.code = v.product_code
    WHERE v.barcode = ? COLLATE NOCASE
  `);
  const trackProductUnitsSold = db.prepare(productSaleUnitsInsert(true));
  const getProductUnitsSold = db.prepare('SELECT units_sold FROM products WHERE code = ?');
  const getSaleByRequest = db.prepare('SELECT id, items_json AS itemsJson, payment_method AS paymentMethod, card_charge_json AS chargeJson, coupons_json AS couponsJson, cash_received_cents AS cashReceivedCents, payments_json AS paymentsJson, recorded_by AS recordedBy, customer_json AS customerJson FROM sales WHERE request_id = ?');

  const kitColumns = 'id, name, coupon_id AS couponId, barcode';
  const listKits = db.prepare('SELECT ' + kitColumns + ' FROM kits ORDER BY name COLLATE NOCASE, id');
  const findKitByBarcode = db.prepare('SELECT ' + kitColumns + ' FROM kits WHERE barcode = ?');
  const createKit = db.prepare('INSERT INTO kits (name, barcode) VALUES (?, ?) RETURNING ' + kitColumns);
  const renameKit = db.prepare('UPDATE kits SET name = ? WHERE id = ? RETURNING ' + kitColumns);
  const generateKitBarcode = kitBarcodeGenerator(db);
  const setKitCoupon = db.prepare('UPDATE kits SET coupon_id = ? WHERE id = ?');
  const getKitCoupon = db.prepare('SELECT coupon_id AS couponId FROM kits WHERE id = ?');
  const deleteKit = db.prepare('DELETE FROM kits WHERE id = ?');
  const updateKitProduct = db.prepare('UPDATE kit_products SET quantity = ? WHERE kit_id = ? AND product_id = ?');
  const removeKitProduct = db.prepare('DELETE FROM kit_products WHERE kit_id = ? AND product_id = ?');
  const listKitProducts = db.prepare(`
    SELECT p.id AS productId, CASE WHEN p.item_code_missing = 0 THEN p.code END AS itemCode,
      p.name, p.unit, kp.quantity, 0 AS manual, NULL AS priceCents, NULL AS bulkVariantId, p.variable_price AS variablePrice
    FROM kit_products kp JOIN products p ON p.id = kp.product_id
    WHERE kp.kit_id = $kitId
    UNION ALL
    SELECT id, item_code, name, unit, quantity, 1, price_cents, NULL, 0
    FROM kit_manual_products WHERE kit_id = $kitId
    UNION ALL
    SELECT 'bulk:' || b.id, COALESCE(b.barcode, CASE WHEN p.item_code_missing = 0 THEN p.code END),
      COALESCE(NULLIF(b.granel_name, ''), p.name), b.unit, kb.quantity_milli / 1000.0, 0, b.unit_price_cents, b.id, p.variable_price
    FROM kit_bulk_products kb JOIN bulk_product_variants b ON b.id = kb.variant_id
    JOIN products p ON p.code = b.product_code WHERE kb.kit_id = $kitId
    ORDER BY name COLLATE NOCASE, productId
  `);
  const insertKitBulkProduct = db.prepare(`
    INSERT INTO kit_bulk_products (kit_id, variant_id, quantity_milli)
    SELECT k.id, b.id, ? FROM kits k CROSS JOIN bulk_product_variants b WHERE k.id = ? AND b.id = ?
    ON CONFLICT (kit_id, variant_id) DO UPDATE SET quantity_milli = quantity_milli + excluded.quantity_milli
    WHERE quantity_milli <= 9007199254740991 - excluded.quantity_milli
  `);
  const updateKitBulkProduct = db.prepare('UPDATE kit_bulk_products SET quantity_milli = ? WHERE kit_id = ? AND variant_id = ?');
  const removeKitBulkProduct = db.prepare('DELETE FROM kit_bulk_products WHERE kit_id = ? AND variant_id = ?');
  const getKitBulkProduct = db.prepare(`
    SELECT b.unit_price_cents AS priceCents FROM kit_bulk_products kb
    JOIN bulk_product_variants b ON b.id = kb.variant_id WHERE kb.kit_id = ? AND kb.variant_id = ?
  `);

  function bulkQuantityMilli(quantity) {
    const milli = Math.round(quantity * 1000);
    return Number.isSafeInteger(milli) && milli > 0 && milli / 1000 === quantity ? milli : null;
  }

  const insertKitManualProduct = db.prepare(`
    INSERT INTO kit_manual_products (id, kit_id, name, item_code, unit, quantity, price_cents)
    SELECT ?, id, ?, ?, ?, ?, ? FROM kits WHERE id = ?
  `);
  const updateKitManualProduct = db.prepare(`
    UPDATE kit_manual_products SET name = ?, item_code = ?, unit = ?, quantity = ?, price_cents = ?
    WHERE kit_id = ? AND id = ?
  `);
  const removeKitManualProduct = db.prepare('DELETE FROM kit_manual_products WHERE kit_id = ? AND id = ?');
  const getKitManualProduct = db.prepare('SELECT price_cents AS priceCents FROM kit_manual_products WHERE kit_id = ? AND id = ?');
  const addKitProduct = db.prepare(`
    INSERT INTO kit_products (kit_id, product_id, quantity)
    SELECT k.id, p.id, ? FROM kits k CROSS JOIN products p WHERE k.id = ? AND p.id = ?
    ON CONFLICT (kit_id, product_id) DO UPDATE SET quantity = kit_products.quantity + excluded.quantity
    WHERE kit_products.quantity <= 9007199254740991 - excluded.quantity
  `);
  const listSuppliers = db.prepare('SELECT id, name FROM suppliers ORDER BY name COLLATE NOCASE, id');
  const insertSupplier = db.prepare('INSERT INTO suppliers (name) VALUES (?) RETURNING id, name');
  const updateSupplier = db.prepare('UPDATE suppliers SET name = ? WHERE id = ? RETURNING id, name');
  const removeSupplier = db.prepare('DELETE FROM suppliers WHERE id = ?');

  const quotationWithSupplier = `
    SELECT q.id, q.name, q.status, q.created_at AS createdAt, q.supplier_id AS supplierId, s.name AS supplierName, q.use_supplier_catalog AS useSupplierCatalog,
      (SELECT id FROM purchases WHERE quotation_id = q.id) AS purchaseId
    FROM quotations q LEFT JOIN suppliers s ON s.id = q.supplier_id
  `;
  const purchaseColumns = 'id, quotation_id AS quotationId, quotation_name AS quotationName, order_number AS orderNumber, supplier_id AS supplierId, supplier_name AS supplierName, created_at AS createdAt, status, revision, items_json AS itemsJson';
  const listPurchases = db.prepare(`SELECT ${purchaseColumns} FROM purchases ORDER BY id DESC`);
  const purchaseProductBarcode = db.prepare('SELECT barcode FROM products WHERE id = ?');
  const purchasePayments = db.prepare(`
    SELECT id, request_id AS requestId, amount_cents AS amountCents, method, created_at AS createdAt, evidence_base64 IS NOT NULL AS hasEvidence
    FROM purchase_payments WHERE purchase_id = ? ORDER BY id
  `);
  const insertPurchasePayment = db.prepare('INSERT INTO purchase_payments (purchase_id, request_id, amount_cents, method, evidence_base64) VALUES (?, ?, ?, ?, ?)');
  const purchasePaymentEvidence = db.prepare('SELECT evidence_base64 AS evidence FROM purchase_payments WHERE id = ?');
  const setPurchasePaymentEvidence = db.prepare('UPDATE purchase_payments SET evidence_base64 = ? WHERE id = ? AND evidence_base64 IS NULL');
  function purchaseBalance(items, payments) {
    const cost = items.reduce((sum, item) => sum + BigInt(item.receivedQuantity) * BigInt(item.invoicedUnitCostCents ?? item.unitCostCents), 0n);
    return payments.reduce((balance, payment) => balance - BigInt(payment.amountCents), cost);
  }

  const getPurchase = db.prepare(`SELECT ${purchaseColumns} FROM purchases WHERE id = ?`);
  function normalizePurchaseOrderNumber(value) {
    if (typeof value !== 'string') return null;
    const number = value.trim().normalize('NFC').toLocaleUpperCase('es');
    return /^[\p{L}\p{N}][\p{L}\p{N} ._/\-]{0,39}$/u.test(number) ? number : null;
  }
  const purchaseByOrderNumber = db.prepare('SELECT id FROM purchases WHERE order_number = ? COLLATE NOCASE');
  const updatePurchaseOrderNumber = db.prepare('UPDATE purchases SET order_number = ? WHERE id = ?');
  const insertPurchase = db.prepare(`
    INSERT INTO purchases (quotation_id, quotation_name, supplier_id, supplier_name, items_json, order_number)
    VALUES (?, ?, ?, ?, ?, ?) RETURNING id
  `);
  const updatePurchaseReceipt = db.prepare(`
    UPDATE purchases SET status = ?, items_json = ?, revision = revision + 1 WHERE id = ?
  `);
  const listQuotations = db.prepare(quotationWithSupplier + ' ORDER BY q.id DESC');
  const getQuotation = db.prepare(quotationWithSupplier + ' WHERE q.id = ?');
  const getSupplier = db.prepare('SELECT id FROM suppliers WHERE id = ?');
  const insertQuotation = db.prepare('INSERT INTO quotations (name, supplier_id, use_supplier_catalog) VALUES (?, ?, 1) RETURNING id');
  const updateQuotation = db.prepare(`
    UPDATE quotations SET name = ?, supplier_id = CASE WHEN ? THEN ? ELSE supplier_id END, status = COALESCE(?, status)
    WHERE id = ? RETURNING id
  `);
  const quotationReview = db.prepare(`
    SELECT count(*) AS itemCount, count(*) FILTER (WHERE reviewed = 0) AS unreviewed
    FROM quotation_items WHERE quotation_id = ?
  `);
  const editableQuotationIds = `SELECT id FROM quotations WHERE status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM purchases WHERE quotation_id = quotations.id)`;
  const isPendingQuotation = db.prepare(`SELECT 1 WHERE ? IN (${editableQuotationIds})`);
  const removeQuotation = db.prepare('DELETE FROM quotations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM purchases WHERE quotation_id = quotations.id)');
  const listQuotationItems = db.prepare(`
    SELECT qi.id, qi.product_id AS productId, p.code AS productCode,
      CASE WHEN p.id IS NULL THEN qi.item_code WHEN p.item_code_missing = 0 THEN p.code END AS itemCode,
      COALESCE(p.name, qi.product_name, '') AS name,
      CASE WHEN p.id IS NULL THEN qi.unit ELSE p.unit END AS unit, qi.quantity, qi.reviewed, qi.manual, qi.manual_brand_id AS manualBrandId,
      COALESCE(p.buy_price_cents, qi.manual_cost_cents) AS unitCostCents
    FROM quotation_items qi LEFT JOIN products p ON p.id = qi.product_id
    WHERE qi.quotation_id = ? ORDER BY qi.id
  `);
  const addQuotationItem = db.prepare(`
    INSERT INTO quotation_items (quotation_id, product_id, quantity)
    SELECT q.id, p.id, ?
    FROM products p JOIN quotations q ON q.id = ?
    WHERE p.code = ? AND q.id IN (${editableQuotationIds}) AND (
      q.supplier_id IS NULL OR EXISTS (
        SELECT 1 FROM supplier_products sp WHERE sp.supplier_id = q.supplier_id AND sp.product_id = p.id
      )
    )
    ON CONFLICT (quotation_id, product_id) DO UPDATE SET quantity = quantity + excluded.quantity
    WHERE reviewed = 0 AND quantity <= 9007199254740991 - excluded.quantity
  `);
  const addManualQuotationItem = db.prepare(`
    INSERT INTO quotation_items (quotation_id, product_name, quantity, item_code, unit, manual, manual_brand_id)
    SELECT id, ?, ?, ?, ?, 1, ? FROM quotations WHERE id = ? AND id IN (${editableQuotationIds})
  `);
  const manualProductForCatalog = db.prepare(`
    SELECT item_code AS code, product_name AS name, unit, manual_brand_id AS brandId, manual_cost_cents AS buyPriceCents
    FROM quotation_items WHERE quotation_id = ? AND id = ? AND manual = 1
  `);
  const linkManualProduct = db.prepare(`
    UPDATE quotation_items
    SET product_id = (SELECT id FROM products WHERE code = ?),
        manual = 0, item_code = NULL, product_name = NULL, unit = NULL, manual_brand_id = NULL, manual_cost_cents = NULL
    WHERE quotation_id = ? AND id = ? RETURNING product_id AS productId
  `);
  const quotationCostTarget = db.prepare(`
    SELECT qi.product_id AS productId, qi.manual
    FROM quotation_items qi
    WHERE qi.quotation_id = ? AND qi.id = ? AND qi.reviewed = 0
  `);
  const setManualQuotationCost = db.prepare('UPDATE quotation_items SET manual_cost_cents = ? WHERE quotation_id = ? AND id = ?');
  const setProductPurchaseCost = db.prepare('UPDATE products SET buy_price_cents = ? WHERE id = ?');
  const updateManualQuotationItem = db.prepare(`
    UPDATE quotation_items SET product_name = ?, quantity = ?, item_code = ?, unit = ?, manual_brand_id = ?
    WHERE quotation_id = ? AND id = ? AND manual = 1 AND reviewed = 0
      AND quotation_id IN (${editableQuotationIds})
  `);
  function saveManualQuotationItem(quotationId, input, id) {
    const { name, quantity, code, unit, brandId = null } = input ?? {};
    if (!Number.isSafeInteger(quotationId) || typeof name !== 'string' || !name.trim() ||
        !Number.isSafeInteger(quantity) || quantity < 1 || typeof code !== 'string' ||
        (brandId !== null && (!Number.isSafeInteger(brandId) || brandId < 1)) ||
        (unit !== null && !validUnit(unit))) return false;
    const values = [name.trim(), quantity, code.trim() || null, unit, brandId, quotationId];
    return (id === undefined ? addManualQuotationItem.run(...values) : updateManualQuotationItem.run(...values, id)).changes > 0;
  }

  const updateQuotationItem = db.prepare(`UPDATE quotation_items SET quantity = ? WHERE quotation_id = ? AND id = ? AND reviewed = 0 AND quotation_id IN (${editableQuotationIds})`);
  const setQuotationItemReviewed = db.prepare(`
    UPDATE quotation_items SET reviewed = ?
    WHERE quotation_id = ? AND id = ? AND quantity = ?
      AND quotation_id IN (${editableQuotationIds})
      AND (? = 0 OR COALESCE(
        (SELECT buy_price_cents FROM products WHERE id = quotation_items.product_id), manual_cost_cents
      ) IS NOT NULL)
  `);
  const deleteQuotationItem = db.prepare(`DELETE FROM quotation_items WHERE quotation_id = ? AND id = ? AND reviewed = 0 AND quotation_id IN (${editableQuotationIds})`);

  const summaryColumns = 'code, CASE WHEN item_code_missing = 0 THEN code END AS itemCode, secondary_code AS secondaryCode, barcode, barcode_format AS barcodeFormat, description, name, brand_id AS brandId, (SELECT name FROM brands WHERE id = products.brand_id) AS brand, category_id AS categoryId, (SELECT name FROM categories WHERE id = products.category_id) AS category, size, price_cents AS priceCents, buy_price_cents AS buyPriceCents, offer_price_cents AS offerPriceCents, offer_enabled AS offerEnabled, offer_ends_on AS offerEndsOn, variable_price AS variablePrice, stock, unit, content';
  const columns = `id, ${summaryColumns}, image_key AS imageKey`;
  const byCode = db.prepare(`SELECT ${columns} FROM products WHERE code = ?`);
  const secondaryCodeUsedByOther = db.prepare('SELECT 1 FROM products WHERE secondary_code COLLATE NOCASE = ? AND code IS NOT ? LIMIT 1');
  const byBarcodeInsensitive = db.prepare('SELECT 1 FROM products WHERE barcode COLLATE NOCASE = ? AND code IS NOT ? LIMIT 1');
  const byBarcode = db.prepare(`SELECT ${columns} FROM products WHERE barcode = ?`);
  const selectBarcodeSettings = db.prepare('SELECT prefix, digit_count AS digitCount FROM barcode_settings WHERE id = 1');
  const upsertBarcodeSettings = db.prepare(`
    INSERT INTO barcode_settings (id, prefix, digit_count) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET prefix = excluded.prefix, digit_count = excluded.digit_count
  `);
  function getBarcodeSettings() {
    return selectBarcodeSettings.get() ?? { prefix: 'BAR-', digitCount: 9 };
  }

  const internalCodePrefixes = new Map([
    ['code', 'INT'],
    ['secondaryCode', 'SEC'],
  ]);
  const byCaseInsensitiveCode = db.prepare(`
    SELECT ${columns} FROM products
    WHERE code COLLATE NOCASE = ? OR barcode COLLATE NOCASE = ? OR secondary_code COLLATE NOCASE = ?
    LIMIT 2
  `);
  const photosByCode = db.prepare(`
    SELECT code, image_key AS imageKey FROM products
    WHERE code IN (SELECT value FROM json_each(?)) AND image_key IS NOT NULL
  `);
  const list = db.prepare(`SELECT id, ${summaryColumns} FROM products ORDER BY code`);

  const insertProduct = db.prepare(`
    INSERT INTO products (code, item_code_missing, secondary_code, barcode, barcode_format, description, name, brand_id, category_id, size, price_cents, buy_price_cents, offer_price_cents, offer_enabled, offer_ends_on, variable_price, stock, unit, content, image_key)
    VALUES (:code, :itemCodeMissing, :secondaryCode, :barcode, :barcodeFormat, :description, :name, :brandId, :categoryId, :size, :priceCents, :buyPriceCents, :offerPriceCents, :offerEnabled, :offerEndsOn, :variablePrice, :stock, :unit, :content, :imageKey)
    RETURNING ${columns}
  `);

  const copyProduct = db.prepare(`
    INSERT INTO products (code, name, secondary_code, description, brand_id, category_id, size,
      price_cents, buy_price_cents, offer_price_cents, offer_enabled, offer_ends_on, variable_price, stock, unit, content, image_key)
    SELECT ?, 'Copia de ' || coalesce(nullif(name, ''), 'Producto sin nombre'), secondary_code,
      description, brand_id, category_id, size, price_cents, buy_price_cents, offer_price_cents,
      offer_enabled, offer_ends_on, variable_price, stock, unit, content, image_key
    FROM products WHERE code = ? RETURNING code, name
  `);

  const remove = db.prepare('DELETE FROM products WHERE code = ?');

  const update = db.prepare(`
    UPDATE products SET code = :code, item_code_missing = :itemCodeMissing, secondary_code = :secondaryCode, barcode = :barcode, barcode_format = :barcodeFormat, description = :description, name = :name, brand_id = :brandId,
      category_id = :categoryId, size = :size, price_cents = :priceCents, buy_price_cents = :buyPriceCents,
      offer_price_cents = :offerPriceCents, offer_enabled = :offerEnabled, offer_ends_on = :offerEndsOn, variable_price = :variablePrice, stock = :stock, unit = :unit, content = :content, image_key = :imageKey
    WHERE code = :originalCode RETURNING ${columns}
  `);

  const setProductBarcode = db.prepare(`
    UPDATE products SET barcode = ?, barcode_format = NULL
    WHERE code = ? AND barcode IS NULL
    RETURNING ${columns}
  `);

  const brandById = db.prepare('SELECT id FROM brands WHERE id = ?');
  const listBrands = db.prepare(`
    SELECT id, name, image_url AS imageUrl, (SELECT count(*) FROM products WHERE brand_id = brands.id) AS productCount
    FROM brands ORDER BY id <> 1, name
  `);
  const addBrand = db.prepare('INSERT INTO brands (name, image_url) VALUES (?, ?) ON CONFLICT(name) DO NOTHING');
  const updateBrand = db.prepare(`
    UPDATE OR IGNORE brands SET name = :name,
      image_url = CASE WHEN :replacePhoto THEN :photo ELSE image_url END
    WHERE id = :id
  `);
  const removeBrand = db.prepare(`
    DELETE FROM brands WHERE id = ? AND id <> 1 AND NOT EXISTS (SELECT 1 FROM products WHERE brand_id = brands.id)
  `);

  const categoryById = db.prepare('SELECT id FROM categories WHERE id = ?');
  const listUnits = db.prepare('SELECT name FROM product_units ORDER BY name');
  const unitExists = db.prepare('SELECT 1 FROM product_units WHERE name = ?');
  const createUnit = db.prepare('INSERT INTO product_units (name) VALUES (?) ON CONFLICT DO NOTHING');
  const renameUnit = db.prepare('UPDATE product_units SET name = ? WHERE name = ?');
  const deleteUnit = db.prepare('DELETE FROM product_units WHERE name = ?');
  const unitTables = ['products', 'bulk_product_variants', 'kit_manual_products', 'quotation_items'];
  const unitReferences = unitTables.map((table) => db.prepare(`SELECT 1 FROM ${table} WHERE unit = ? LIMIT 1`));
  const updateUnitReferences = unitTables.map((table) => db.prepare(`UPDATE ${table} SET unit = ? WHERE unit = ?`));
  const validUnit = (unit) => typeof unit === 'string' && !!unitExists.get(unit);

  const listCategories = db.prepare(`
    SELECT id, name, (SELECT count(*) FROM products WHERE category_id = categories.id) AS productCount
    FROM categories ORDER BY id <> 1, name
  `);
  const addCategory = db.prepare('INSERT INTO categories (name) VALUES (?) ON CONFLICT(name) DO NOTHING');
  const updateCategory = db.prepare('UPDATE OR IGNORE categories SET name = ? WHERE id = ? AND id <> 1');
  const removeCategory = db.prepare(`
    DELETE FROM categories WHERE id = ? AND id <> 1
      AND NOT EXISTS (SELECT 1 FROM products WHERE category_id = categories.id)
  `);

  function identifierTaken(value, originalCode, includeSecondary = true) {
    if (bulkBarcodeOwner.get(value) || findKitByBarcode.get(value)) return true;
    const codeMatch = byCode.get(value);
    const barcodeMatch = byBarcode.get(value);
    return [codeMatch, barcodeMatch].some((match) => match && match.code !== originalCode) ||
      (includeSecondary && !!secondaryCodeUsedByOther.get(value, originalCode));
  }

  function suggestInternalCode(field = 'code') {
    const internalPrefix = internalCodePrefixes.get(field);
    if (!internalPrefix && field !== 'barcode') return null;
    const { prefix, digitCount } = field === 'barcode'
      ? getBarcodeSettings() : { prefix: internalPrefix + '-', digitCount: 9 };
    for (let attempt = 0; attempt < 32; attempt++) {
      const digits = String(randomInt(10 ** digitCount)).padStart(digitCount, '0');
      const code = prefix + digits;
      if (!byCaseInsensitiveCode.get(code, code, code) && !bulkBarcodeOwner.get(code) && !findKitByBarcode.get(code)) return code;
    }
    return null;
  }

  function transaction(action, rollback = () => false) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec(rollback(result) ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function writeProduct(input, originalCode, importing = false) {
    if (originalCode !== null && (typeof originalCode !== 'string' || !originalCode.trim())) {
      return { status: 'invalid' };
    }
    if (!input || productFields.some((field) => typeof input[field] !== 'string')) {
      return { status: 'invalid' };
    }
    const { priceCents, buyPriceCents, offerPriceCents } = input;
    if (input.stock !== undefined && (!Number.isSafeInteger(input.stock) || input.stock < 0)) return { status: 'invalid-stock' };
    if ([priceCents, buyPriceCents, offerPriceCents].some((price) => price != null && !isPrice(price))) {
      return { status: 'invalid' };
    }

    const { photo } = input;
    if (input.barcodeFormat != null && (typeof input.barcodeFormat !== 'string' || !/^[a-z0-9-]{1,48}$/i.test(input.barcodeFormat))) {
      return { status: 'invalid' };
    }
    if ([input.barcode, input.secondaryCode, input.description, input.size, input.content].some((value) => value != null && typeof value !== 'string')) {
      return { status: 'invalid' };
    }
    if (!isPhoto(photo)) return { status: 'invalid' };

    const fields = Object.fromEntries(productFields.map((field) => [field, input[field].trim()]));
    const existing = originalCode === null ? null : byCode.get(originalCode);
    if (originalCode !== null && !existing) {
      return { status: 'missing' };
    }
    const itemCodeMissing = !fields.code;
    if (!importing && ((itemCodeMissing && existing?.itemCode !== null) || (!fields.name && existing?.name !== ''))) {
      return { status: 'invalid' };
    }
    if (itemCodeMissing) {
      fields.code = existing?.code ?? 'import-' + randomUUID();
    }
    const brandId = input.brandId === undefined ? existing?.brandId ?? 1 : input.brandId;
    if (!Number.isSafeInteger(brandId) || !brandById.get(brandId)) {
      return { status: 'invalid-brand' };
    }
    const categoryId = input.categoryId === undefined ? existing?.categoryId ?? 1 : input.categoryId;
    if (!Number.isSafeInteger(categoryId) || !categoryById.get(categoryId)) {
      return { status: 'invalid-category' };
    }
    const secondaryCode = input.secondaryCode === undefined ? existing?.secondaryCode ?? null : input.secondaryCode?.trim() || null;
    const description = input.description === undefined ? existing?.description ?? null : input.description?.trim() || null;
    const secondaryCodeTaken = secondaryCode !== null && identifierTaken(secondaryCode, originalCode, false);
    const codeTaken = identifierTaken(fields.code, originalCode);
    const barcode = input.barcode === undefined ? existing?.barcode ?? null : input.barcode?.trim() || null;
    const barcodeTaken = barcode !== null && (identifierTaken(barcode, originalCode) || !!byBarcodeInsensitive.get(barcode, originalCode));
    if (codeTaken || barcodeTaken || secondaryCodeTaken) {
      return { status: 'duplicate', codeTaken, barcodeTaken, secondaryCodeTaken };
    }
    const variablePrice = input.variablePrice ?? (existing?.variablePrice === 1);
    if (typeof variablePrice !== 'boolean') return { status: 'invalid' };
    const requestedOffer = input.offerEnabled ?? (existing?.offerEnabled === 1);
    const offerEnabled = !variablePrice && requestedOffer;
    const offerEndsOn = input.offerEndsOn === undefined ? existing?.offerEndsOn ?? null : input.offerEndsOn;
    const offerPrice = offerPriceCents === undefined ? existing?.offerPriceCents ?? null : offerPriceCents;
    if (typeof requestedOffer !== 'boolean' || (offerEnabled && offerPrice === null) ||
        (offerEndsOn !== null && !isCalendarDate(offerEndsOn))) return { status: 'invalid' };
    const imageKey = photo === undefined ? existing?.imageKey ?? null : photo;
    const barcodeFormat = barcode === null ? null : (input.barcodeFormat === undefined ? existing?.barcodeFormat ?? null : input.barcodeFormat);
    const size = input.size === undefined ? existing?.size ?? null : input.size?.trim() || null;
    const unit = input.unit === undefined ? existing?.unit ?? null : input.unit;
    if (unit !== null && !validUnit(unit)) return { status: 'invalid-unit' };
    const content = input.content === undefined ? existing?.content ?? null : input.content?.trim() || null;
    const values = {
      ...fields, unit, content, stock: input.stock ?? existing?.stock ?? 0, itemCodeMissing: Number(itemCodeMissing), barcode, brandId, categoryId, secondaryCode, description, barcodeFormat, size, imageKey,
      priceCents: priceCents === undefined ? existing?.priceCents ?? null : priceCents,
      buyPriceCents: buyPriceCents === undefined ? existing?.buyPriceCents ?? null : buyPriceCents,
      offerPriceCents: offerPrice, offerEnabled: Number(offerEnabled), offerEndsOn, variablePrice: Number(variablePrice),
    };
    const product = existing ? update.get({ ...values, originalCode }) : insertProduct.get(values);
    return { status: 'saved', product: { ...product } };
  }

  function importRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) throw Error('Selecciona al menos una fila de productos.');
    return transaction(() => {
      const errors = [];
      let imported = 0;
      let updated = 0;
      const resolveBrand = importGroupResolver(listBrands.all(), 'generica', (name) => addBrand.run(name, null).lastInsertRowid);
      const resolveCategory = importGroupResolver(listCategories.all(), 'sin categoria', (name) => addCategory.run(name).lastInsertRowid);
      for (const row of rows) {
        const input = row?.product;
        const code = typeof input?.code === 'string' ? input.code.trim() : '';
        const barcode = typeof input?.barcode === 'string' ? input.barcode.trim() : '';
        const byItemCode = code ? byCode.get(code) : null;
        const codeMatch = byItemCode?.itemCode ? byItemCode : null;
        const barcodeMatch = barcode ? byBarcode.get(barcode) : null;
        if (barcodeMatch && (codeMatch ? codeMatch.code !== barcodeMatch.code : code && barcodeMatch.itemCode)) {
          errors.push({ row: row.number, message: 'El código de producto y el código de barras no corresponden al mismo producto.' });
          continue;
        }
        const existing = codeMatch ?? barcodeMatch;
        const groupValue = (value) => value === undefined ||
          (existing && typeof value === 'string' && !value.trim());
        const brandId = groupValue(row?.brandName) ? input?.brandId : resolveBrand(row.brandName);
        const categoryId = groupValue(row?.categoryName) ? input?.categoryId : resolveCategory(row.categoryName);
        if (brandId === null || categoryId === null) {
          const [label, name] = brandId === null ? ['marca', row.brandName] : ['categoría', row.categoryName];
          errors.push({ row: row.number, message: `No se pudo identificar la ${label} «${name}». Revisa el nombre en el catálogo.` });
          continue;
        }

        const validInput = input && typeof input === 'object' && !Array.isArray(input) &&
          productFields.every((field) => input[field] === undefined || typeof input[field] === 'string');
        let values = validInput ? { ...input, code, name: input.name?.trim() ?? '', brandId, categoryId } : null;
        if (existing && values) {
          values = Object.fromEntries(Object.entries(values).filter(([, value]) =>
            value != null && (typeof value !== 'string' || value.trim())));
          values.code = code || existing.itemCode || '';
          values.name = input.name?.trim() || existing.name;
          if (barcode && barcode !== existing.barcode && values.barcodeFormat === undefined) values.barcodeFormat = null;
        }
        const result = writeProduct(values, existing?.code ?? null, true);
        if (result.status === 'saved') {
          if (existing) updated++;
          else imported++;
          continue;
        }

        let message = 'Revisa los datos del producto y sus precios.';
        if (result.status === 'invalid-unit') message = 'Selecciona una unidad configurada.';
        if (result.status === 'invalid-stock') message = 'El stock debe ser un número entero mayor o igual a cero.';
        if (result.status === 'invalid-brand') message = 'La marca seleccionada no está disponible.';
        if (result.status === 'invalid-category') message = 'La categoría seleccionada no está disponible.';
        if (result.status === 'duplicate') {
          const fields = [
            result.codeTaken && 'código de producto',
            result.barcodeTaken && 'código de barras',
            result.secondaryCodeTaken && 'código secundario',
          ].filter(Boolean);
          message = 'Campos con valores que ya están en uso: ' + fields.join(', ') + '.';
        }
        errors.push({ row: row?.number, message });
      }
      return { imported: errors.length ? 0 : imported, updated: errors.length ? 0 : updated, errors };
    }, (result) => result.errors.length > 0);
  }

  return {
    getBusinessInfo() {
      return getBusinessInfo.get() ?? null;
    },
    saveBusinessInfo(input) {
      const fields = ['name', 'address', 'phone', 'email'];
      if (!input || fields.some((field) => typeof input[field] !== 'string')) return null;
      const [name, address, phone, email] = fields.map((field) => input[field].trim());
      if (!name || name.length > 120 || address.length > 300 || phone.length > 40 || email.length > 254 ||
          (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return null;
      if (input.shortDescription !== undefined && typeof input.shortDescription !== 'string') return null;
      const shortDescription = input.shortDescription?.trim() ?? null;
      if (shortDescription !== null && shortDescription.length > 160) return null;
      if (input.ticketMessage !== undefined && typeof input.ticketMessage !== 'string') return null;
      const ticketMessage = input.ticketMessage?.trim() ?? null;
      if (ticketMessage !== null && ticketMessage.length > 240) return null;
      const ticketMessageExpiresOn = input.ticketMessageExpiresOn;
      if (ticketMessageExpiresOn !== undefined && ticketMessageExpiresOn !== '' && !validCalendarDate(ticketMessageExpiresOn)) return null;
      const style = input.ticketMessageStyle;
      if (style !== undefined && !['normal', 'bold', 'italic', 'bolditalic'].includes(style)) return null;
      saveBusinessInfo.run(name, address, phone, email, shortDescription, ticketMessage, ticketMessageExpiresOn ?? null, style ?? null);
      return getBusinessInfo.get();
    },
    listBulkProducts(productCode) {
      if (productCode === undefined) return listBulkProducts.all();
      return typeof productCode === 'string' ? listBulkProductsForCode.all(productCode) : [];
    },
    findBulkProductByBarcode(barcode) {
      return typeof barcode === 'string' && barcode.trim() ? findBulkProductByBarcode.get(barcode.trim()) ?? null : null;
    },
    createBulkProduct(input) {
      if (!validBulkProduct(input) || !validUnit(input.unit)) return { status: 'invalid' };
      return transaction(() => {
        const barcode = input.barcode?.trim() || null;
        if (barcode && (bulkBarcodeOwner.get(barcode) || findKitByBarcode.get(barcode) || byCaseInsensitiveCode.get(barcode, barcode, barcode))) {
          return { status: 'duplicate' };
        }
        const inserted = insertBulkProduct.get(input.unit, input.unitPriceCents, input.granelName?.trim() || null, barcode, input.productCode);
        return inserted ? { status: 'saved', product: getBulkProduct.get(inserted.id) } : { status: 'missing' };
      });
    },
    updateBulkProduct(id, input) {
      if (!Number.isSafeInteger(id) || id < 1 || !validBulkProduct(input) || !validUnit(input.unit)) return { status: 'invalid' };
      const { productCode, unit, unitPriceCents } = input;
      return transaction(() => {
        const barcode = input.barcode?.trim() || null;
        if (barcode) {
          if (findKitByBarcode.get(barcode)) return { status: 'duplicate' };
          const owner = bulkBarcodeOwner.get(barcode);
          if ((owner && owner.id !== id) || byCaseInsensitiveCode.get(barcode, barcode, barcode)) {
            return { status: 'duplicate' };
          }
        }
        const updated = updateBulkProduct.get({
          id, productCode, unit, unitPriceCents,
          setGranelName: Number(input.granelName !== undefined), granelName: input.granelName?.trim() || null,
          setBarcode: Number(input.barcode !== undefined), barcode,
        });
        return updated ? { status: 'saved', product: getBulkProduct.get(id) } : { status: 'missing' };
      });
    },
    deleteBulkProduct(id) {
      return Number.isSafeInteger(id) && id > 0 && removeBulkProduct.run(id).changes > 0;
    },
    getBarcodeSettings,
    saveBarcodeSettings(settings) {
      const { prefix, digitCount } = settings ?? {};
      if (typeof prefix !== 'string' || !/^[A-Z0-9_-]{0,16}$/.test(prefix) ||
          !Number.isInteger(digitCount) || digitCount < 4 || digitCount > 12) return false;
      upsertBarcodeSettings.run(prefix, digitCount);
      return true;
    },
    suggestInternalCode,
    duplicateProduct(originalCode) {
      if (typeof originalCode !== 'string' || !originalCode) return { status: 'missing' };
      return transaction(() => {
        const code = suggestInternalCode();
        if (!code) return { status: 'unavailable' };
        const product = copyProduct.get(code, originalCode);
        return product ? { status: 'saved', ...product } : { status: 'missing' };
      });
    },
    listQuotationItems(quotationId) {
      return Number.isSafeInteger(quotationId) ? listQuotationItems.all(quotationId).map((item) => ({ ...item })) : [];
    },
    addManualQuotationItem(quotationId, input) {
      return saveManualQuotationItem(quotationId, input);
    },
    setQuotationItemCost(quotationId, id, cents) {
      if (!Number.isSafeInteger(quotationId) || !Number.isSafeInteger(id) ||
          (cents !== null && (!Number.isSafeInteger(cents) || cents < 0))) return false;
      return transaction(() => {
        if (!isPendingQuotation.get(quotationId)) return false;
        const line = quotationCostTarget.get(quotationId, id);
        if (!line) return false;
        if (line.manual) return setManualQuotationCost.run(cents, quotationId, id).changes > 0;
        if (!line.productId) return false;
        return setProductPurchaseCost.run(cents, line.productId).changes > 0;
      });
    },
    promoteManualQuotationItem(quotationId, id) {
      if (!Number.isSafeInteger(quotationId) || !Number.isSafeInteger(id)) return 'missing';
      return transaction(() => {
        if (!isPendingQuotation.get(quotationId)) return 'invalid';
        const line = manualProductForCatalog.get(quotationId, id);
        if (!line) return 'missing';
        const code = line.code || suggestInternalCode();
        if (!code) return 'invalid';
        const result = writeProduct({ ...line, code, brandId: line.brandId ?? 1, priceCents: null }, null);
        if (result.status === 'duplicate') return 'duplicate';
        if (result.status !== 'saved') return 'invalid';
        const { productId } = linkManualProduct.get(code, quotationId, id);
        const { supplierId } = getQuotation.get(quotationId);
        if (supplierId !== null) addSupplierProductFromCatalog.run(supplierId, productId);
        return 'saved';
      });
    },
    updateManualQuotationItem(quotationId, id, input) {
      return Number.isSafeInteger(id) && id > 0 && saveManualQuotationItem(quotationId, input, id);
    },
    addQuotationItem(quotationId, productCode, quantity) {
      if (!Number.isSafeInteger(quotationId) || typeof productCode !== 'string' || !Number.isSafeInteger(quantity) || quantity < 1) return false;
      return addQuotationItem.run(quantity, quotationId, productCode).changes > 0;
    },
    setQuotationItemReviewed(quotationId, id, quantity, reviewed) {
      return Number.isSafeInteger(quotationId) && Number.isSafeInteger(id) &&
        Number.isSafeInteger(quantity) && quantity > 0 && typeof reviewed === 'boolean' &&
        setQuotationItemReviewed.run(Number(reviewed), quotationId, id, quantity, Number(reviewed)).changes > 0;
    },
    updateQuotationItem(quotationId, id, quantity) {
      return Number.isSafeInteger(quotationId) && Number.isSafeInteger(id) &&
        Number.isSafeInteger(quantity) && quantity > 0 && updateQuotationItem.run(quantity, quotationId, id).changes > 0;
    },
    deleteQuotationItem(quotationId, id) {
      return Number.isSafeInteger(quotationId) && Number.isSafeInteger(id) && deleteQuotationItem.run(quotationId, id).changes > 0;
    },
    listSupplierProducts(supplierId) {
      return Number.isSafeInteger(supplierId) ? listSupplierProducts.all(supplierId) : [];
    },
    importSupplierProducts(supplierId, productIds) {
      if (!Number.isSafeInteger(supplierId) || !Array.isArray(productIds) ||
          productIds.some((id) => typeof id !== 'string')) return null;
      return transaction(() => {
        if (!getSupplier.get(supplierId)) return null;
        let added = 0;
        let skipped = 0;
        let missing = 0;
        for (const productId of productIds) {
          if (addSupplierProductFromCatalog.run(supplierId, productId).changes > 0) added++;
          else if (supplierProductExists.get(supplierId, productId)) skipped++;
          else missing++;
        }
        return { added, skipped, missing };
      });
    },
    copySupplierPurchasePrices(supplierId, productIds) {
      if (!Number.isSafeInteger(supplierId) || (productIds !== null &&
          (!Array.isArray(productIds) || productIds.some((id) => typeof id !== 'string')))) return null;
      const selection = productIds === null ? null : JSON.stringify(productIds);
      return Number(copySupplierPurchasePrices.run({ 1: supplierId, 2: selection }).changes);
    },
    copyProductPurchasePrice(supplierId, productId) {
      if (!Number.isSafeInteger(supplierId) || typeof productId !== 'string') return null;
      return copyProductPurchasePrice.get(supplierId, productId)?.purchasePriceCents ?? null;
    },
    saveSupplierProduct(supplierId, productId, cents, editing) {
      if (!Number.isSafeInteger(supplierId) || typeof productId !== 'string' ||
          (cents !== null && (!Number.isSafeInteger(cents) || cents < 0)) || typeof editing !== 'boolean') return false;
      const statement = editing ? updateSupplierProduct : addSupplierProduct;
      return statement.run(cents, supplierId, productId).changes > 0;
    },
    deleteSupplierProduct(supplierId, productId) {
      return Number.isSafeInteger(supplierId) && typeof productId === 'string' &&
        deleteSupplierProduct.run(supplierId, productId).changes > 0;
    },
    listKits() {
      return listKits.all();
    },
    findKitByBarcode(barcode) {
      return typeof barcode === 'string' ? findKitByBarcode.get(barcode.trim()) ?? null : null;
    },
    createKit(name) {
      if (typeof name !== 'string') return null;
      const value = name.trim();
      return value.length > 0 && value.length <= 120
        ? transaction(() => createKit.get(value, generateKitBarcode())) : null;
    },
    renameKit(id, name) {
      if (!Number.isSafeInteger(id) || id < 1 || typeof name !== 'string') return null;
      const value = name.trim();
      return value.length > 0 && value.length <= 120 ? renameKit.get(value, id) ?? null : null;
    },
    setKitCoupon(id, couponId) {
      if (!Number.isSafeInteger(id) || (couponId !== null && !Number.isSafeInteger(couponId))) return false;
      return transaction(() => {
        if (couponId !== null && !getCoupon.get(couponId)) return false;
        return setKitCoupon.run(couponId, id).changes > 0;
      });
    },
    deleteKit(id) {
      return Number.isSafeInteger(id) && id > 0 && deleteKit.run(id).changes > 0;
    },
    updateKitProduct(kitId, productId, quantity) {
      if (Number.isSafeInteger(kitId) && typeof productId === 'string' && productId.startsWith('bulk:')) {
        const milli = bulkQuantityMilli(quantity);
        const variantId = Number(productId.slice(5));
        return milli !== null && Number.isSafeInteger(variantId) && updateKitBulkProduct.run(milli, kitId, variantId).changes > 0;
      }
      return Number.isSafeInteger(kitId) && kitId > 0 && typeof productId === 'string' &&
        Number.isSafeInteger(quantity) && quantity > 0 && updateKitProduct.run(quantity, kitId, productId).changes > 0;
    },
    removeKitProduct(kitId, productId) {
      if (Number.isSafeInteger(kitId) && typeof productId === 'string' && productId.startsWith('bulk:')) {
        const variantId = Number(productId.slice(5));
        return Number.isSafeInteger(variantId) && removeKitBulkProduct.run(kitId, variantId).changes > 0;
      }
      return Number.isSafeInteger(kitId) && kitId > 0 && typeof productId === 'string' &&
        (productId.startsWith('manual:') ? removeKitManualProduct : removeKitProduct).run(kitId, productId).changes > 0;
    },
    saveKitManualProduct(kitId, input, id = null) {
      const { name, itemCode = null, unit = null, quantity, priceCents = null } = input ?? {};
      if (!Number.isSafeInteger(kitId) || kitId < 1 || typeof name !== 'string' || !name.trim() ||
          name.trim().length > 160 || (itemCode !== null && (typeof itemCode !== 'string' || itemCode.trim().length > 60)) ||
          (unit !== null && !validUnit(unit)) ||
          !Number.isSafeInteger(quantity) || quantity < 1 ||
          (priceCents !== null && (!Number.isSafeInteger(priceCents) || priceCents < 0 || !Number.isSafeInteger(priceCents * quantity))) ||
          (id !== null && (typeof id !== 'string' || !id.startsWith('manual:')))) return false;
      const values = [name.trim(), itemCode?.trim() || null, unit, quantity, priceCents, kitId];
      return (id === null ? insertKitManualProduct.run('manual:' + randomUUID(), ...values)
        : updateKitManualProduct.run(...values, id)).changes > 0;
    },
    listKitProducts(kitId) {
      return Number.isSafeInteger(kitId) && kitId > 0 ? listKitProducts.all({ kitId }) : [];
    },
    addKitBulkProduct(kitId, variantId, quantity) {
      const milli = bulkQuantityMilli(quantity);
      return milli !== null && Number.isSafeInteger(kitId) && Number.isSafeInteger(variantId) &&
        insertKitBulkProduct.run(milli, kitId, variantId).changes > 0;
    },
    addKitProduct(kitId, productId, quantity) {
      return Number.isSafeInteger(kitId) && kitId > 0 && typeof productId === 'string' &&
        Number.isSafeInteger(quantity) && quantity > 0 && addKitProduct.run(quantity, kitId, productId).changes > 0;
    },
    listSuppliers() {
      return listSuppliers.all();
    },
    saveSupplier(name, id) {
      if (typeof name !== 'string' || !name.trim() ||
          (id !== null && (!Number.isSafeInteger(id) || id < 1))) return null;
      return (id === null ? insertSupplier.get(name.trim()) : updateSupplier.get(name.trim(), id)) ?? null;
    },
    deleteSupplier(id) {
      return Number.isSafeInteger(id) && id > 0 && removeSupplier.run(id).changes > 0;
    },
    deleteSale(id) {
      return Number.isSafeInteger(id) && id > 0 && deleteSale.run(id).changes > 0;
    },
    cancelSale(id, code) {
      if (!Number.isSafeInteger(id) || id < 1) return null;
      if (typeof code !== 'string') return null;
      const sale = saleRequest.get(id);
      if (!sale || saleFolio(sale.requestId) !== code.trim().toUpperCase()) return null;
      const createdAt = Date.parse(sale.createdAt);
      if (!Number.isFinite(createdAt)) return null;
      const age = Date.parse(saleDay.format(new Date())) - Date.parse(saleDay.format(createdAt));
      if (age > saleCancellationDays * 86_400_000) return null;
      return cancelSale.get(id)?.canceledAt ?? null;
    },
    getPurchaseCostCardRate() {
      return purchaseCostCardRate.get()?.rate ?? 500;
    },
    savePurchaseCostCardRate(rate) {
      if (!Number.isSafeInteger(rate) || rate < 0 || rate >= 10000) return false;
      return savePurchaseCostCardRate.run(rate).changes > 0;
    },
    getCardCharge() {
      return getCardCharge.get() ?? null;
    },
    saveCardCharge(settings) {
      if (settings === null) {
        removeCardCharge.run();
        return true;
      }
      if (!settings || typeof settings.name !== 'string' || !settings.name.trim() || settings.name.trim().length > 80 ||
          !Number.isInteger(settings.basisPoints) || settings.basisPoints < 1 || settings.basisPoints > 10000 ||
          !['customer', 'business'].includes(settings.payer)) return false;
      saveCardCharge.run(settings.name.trim(), settings.basisPoints, 'business');
      return true;
    },
    requestCommissionPayment(username, ids) {
      if (typeof username !== 'string' || !username || !Array.isArray(ids) || !ids.length ||
          ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) return false;
      return transaction(() => {
        confirmMatureCommissions();
        return requestCommissionPayment.run(JSON.stringify(ids), username, ids.length).changes === ids.length;
      });
    },
    markSaleCommissionPaid(id, paymentMethod = 'cash', pdfBase64 = null) {
      const ids = Array.isArray(id) ? id : [id];
      if (!ids.length || ids.some((saleId) => !Number.isSafeInteger(saleId) || saleId < 1) ||
          !['cash', 'card', 'transfer'].includes(paymentMethod)) return false;
      if (pdfBase64 !== null && (typeof pdfBase64 !== 'string' || pdfBase64.length > 2_000_000 ||
          !/^JVBERi0[A-Za-z0-9+/]*={0,2}$/.test(pdfBase64) || pdfBase64.length % 4 !== 0)) return false;
      const saleIds = JSON.stringify(ids);
      return transaction(() => {
        if (pdfBase64 !== null) {
          const owners = commissionOwners.all(saleIds);
          if (owners.length !== 1 || !owners[0].username) return false;
        }
        confirmMatureCommissions();
        if (paySaleCommissions.run(saleIds, paymentMethod, ids.length).changes !== ids.length) return false;
        if (pdfBase64 !== null) attachCommissionReceipt.run(insertCommissionReceipt.get(pdfBase64).id, saleIds);
        return true;
      });
    },
    listCommissionPayments() {
      const payments = new Map();
      for (const { id, paidAt, method, amountCents, requestId, username } of listCommissionPayments.all()) {
        if (!payments.has(id)) payments.set(id, { id, paidAt, method, username, totalCents: 0, sales: [] });
        const payment = payments.get(id);
        payment.totalCents += amountCents;
        payment.sales.push({ folio: saleFolio(requestId), amountCents });
      }
      return [...payments.values()];
    },
    getCommissionPaymentReceipt(id) {
      if (!Number.isSafeInteger(id) || id < 1) return null;
      return commissionReceipt.get(id)?.pdfBase64 ?? null;
    },
    listSales() {
      confirmMatureCommissions();
      return listSales.all().map(({ itemsJson, chargeJson, couponsJson, paymentsJson, commissionReceiptId, commissionRequestedAt, sellerName, requestId, customerJson, ...sale }) => {
        const items = JSON.parse(itemsJson);
        const cardCharge = chargeJson ? JSON.parse(chargeJson) : null;
        const coupons = JSON.parse(couponsJson ?? '[]');
        const splitPayment = paymentsJson ? JSON.parse(paymentsJson) : null;
        const customerFee = cardCharge?.customerCents ?? (cardCharge?.payer === 'customer' ? cardCharge.cents : 0);
        let paymentAmounts;
        if (splitPayment) {
          paymentAmounts = { ...splitPayment, card: splitPayment.card + customerFee };
        } else if (sale.paymentMethod) {
          const subtotal = items.reduce((sum, item) => sum + item.totalCents, 0);
          const { total } = netSaleAmounts(items, coupons, subtotal);
          paymentAmounts = { cash: 0, card: 0, transfer: 0, [sale.paymentMethod]: total + customerFee };
        }
        const names = items.map(({ name, quantity }) =>
          quantity + ' ' + (name.trim().replace(/\s+/g, ' ') || 'Producto sin nombre'));
        const characters = Array.from(names.join(', '));
        const productSummary = characters.length > 100
          ? characters.slice(0, 99).join('').trimEnd() + '…'
          : characters.join('');
        return {
          ...sale, folio: saleFolio(requestId), productSummary, cardCharge, coupons,
          ...(commissionReceiptId !== null && { commissionReceiptId }),
          ...(commissionRequestedAt !== null && { commissionRequestedAt }),
          ...(sellerName !== null && { sellerName }),
          ...(customerJson && { customer: JSON.parse(customerJson) }),
          ...(splitPayment && { splitPayment }),
          ...(paymentAmounts && { paymentAmounts }),
        };
      });
    },
    listCoupons() {
      const counts = new Map(couponUsage.all().map(({ id, uses }) => [id, uses]));
      const today = couponDayFormat.format(new Date());
      return listCoupons.all().map((coupon) => {
        const uses = counts.get(coupon.id) ?? 0;
        return { ...coupon, stackable: Boolean(coupon.stackable), uses, availability: couponAvailability(coupon, uses, today) };
      });
    },
    createCoupon(code, basisPoints, stackable, usageLimit = null, expiresOn = null) {
      if (typeof code !== 'string' || !/^[A-Z0-9_-]{1,40}$/.test(code) ||
          !Number.isInteger(basisPoints) || basisPoints < 1 || basisPoints > 10000 ||
          typeof stackable !== 'boolean' || !validCouponLimits(usageLimit, expiresOn)) return 'invalid';
      return insertCoupon.run(code, basisPoints, Number(stackable), usageLimit, expiresOn).changes ? 'saved' : 'duplicate';
    },
    updateCouponLimits(id, usageLimit, expiresOn) {
      if (!Number.isSafeInteger(id) || !validCouponLimits(usageLimit, expiresOn)) return false;
      return updateCouponLimits.run(usageLimit, expiresOn, id).changes > 0;
    },
    deleteCoupon(id) {
      return Number.isSafeInteger(id) && removeCoupon.run(id).changes > 0;
    },
    getSaleTicket(id) {
      if (!Number.isSafeInteger(id) || id < 1) return null;
      const sale = getSaleTicket.get(id);
      if (!sale) return null;
      const folio = saleFolio(sale.requestId);
      return {
        id: sale.id, folio, cancellationCode: folio, paymentMethod: sale.paymentMethod, pdfBase64: sale.pdfBase64, createdAt: sale.createdAt, items: JSON.parse(sale.itemsJson),
        cardCharge: sale.chargeJson ? JSON.parse(sale.chargeJson) : null,
        coupons: JSON.parse(sale.couponsJson ?? '[]'), cashReceivedCents: sale.cashReceivedCents, recordedBy: sale.recordedBy, sellerName: sale.sellerName,
        ...(sale.paymentsJson && { splitPayment: JSON.parse(sale.paymentsJson) }),
        business: sale.businessJson === null ? (getBusinessInfo.get() ?? null) : JSON.parse(sale.businessJson),
      };
    },
    recordSale(requestId, items, pdfBase64 = null, paymentMethod = null, expectedCharge = null, coupons = [], cashReceivedCents = null, splitPayment = null, recordedBy = null, commissionBps = 0, sellerName = null, customerId = null) {
      if (!Number.isSafeInteger(commissionBps) || commissionBps < 0 || commissionBps > 10000) return { status: 'invalid' };
      let paymentsJson = null;
      if (splitPayment !== null) {
        const { cash, card, transfer } = splitPayment;
        const amounts = [cash, card, transfer];
        if (paymentMethod !== null || amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0) ||
            amounts.filter((amount) => amount > 0).length < 2 ||
            (cash > 0 ? cashReceivedCents === null || cashReceivedCents < cash : cashReceivedCents !== null)) {
          return { status: 'invalid' };
        }
        paymentsJson = JSON.stringify({ cash, card, transfer });
      }

      if (cashReceivedCents !== null && ((paymentMethod !== 'cash' && splitPayment === null) || !Number.isSafeInteger(cashReceivedCents) || cashReceivedCents < 0)) {
        return { status: 'invalid' };
      }
      if (!Array.isArray(coupons) || coupons.some((coupon) => !coupon || !Number.isSafeInteger(coupon.id) ||
          (coupon.kitId !== undefined && (!Number.isSafeInteger(coupon.kitId) || coupon.kitId < 1))) ||
          new Set(coupons.map(({ kitId, id }) => kitId === undefined ? 'sale:' + id : 'kit:' + kitId)).size !== coupons.length) {
        return { status: 'invalid' };
      }
      if (paymentMethod !== null && paymentMethod !== 'cash' && paymentMethod !== 'card' && paymentMethod !== 'transfer') return { status: 'invalid' };
      if (pdfBase64 !== null && (typeof pdfBase64 !== 'string' || pdfBase64.length % 4 !== 0 ||
          !pdfBase64.startsWith('JVBERi0') || !/^[A-Za-z0-9+/]+={0,2}$/.test(pdfBase64))) {
        return { status: 'invalid' };
      }
      if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) ||
          !Array.isArray(items) || !items.length) return { status: 'invalid' };

      let totalCents = 0;
      const lines = [];
      for (const item of items) {
        if (!item || typeof item.name !== 'string' ||
            (item.code != null && typeof item.code !== 'string') ||
            (item.unit != null && typeof item.unit !== 'string') ||
            !Number.isFinite(item.quantity) || item.quantity <= 0 ||
            !Number.isSafeInteger(item.cents) || item.cents < 0 ||
            !Number.isSafeInteger(item.totalCents) || item.totalCents !== Math.round(item.quantity * item.cents)) {
          return { status: 'invalid' };
        }
        const { name, code, unit, quantity, cents, totalCents: lineTotal } = item;
        lines.push({ name, code: code ?? null, unit: unit ?? null, quantity, cents, totalCents: lineTotal });
        if (item.paymentMethod !== undefined) {
          if (!splitPayment || !['cash', 'card', 'transfer'].includes(item.paymentMethod)) return { status: 'invalid' };
          lines.at(-1).paymentMethod = item.paymentMethod;
        }
        if (item.kitId !== undefined) {
          if (!Number.isSafeInteger(item.kitId) || typeof item.productId !== 'string') return { status: 'invalid' };
          Object.assign(lines.at(-1), { kitId: item.kitId, productId: item.productId });
        }
        totalCents += lineTotal;
      }
      if (!Number.isSafeInteger(totalCents)) return { status: 'invalid' };

      return transaction(() => {
        const existing = getSaleByRequest.get(requestId);
        if (!existing && lines.some(({ unit }) => unit !== null && !validUnit(unit))) return { status: 'invalid' };
        if (customerId != null && !Number.isSafeInteger(customerId)) return { status: 'invalid' };
        const customer = existing?.customerJson ? JSON.parse(existing.customerJson) : !existing && customerId != null ? customerById.get(customerId) : null;
        const hasClientTariff = customer && customer.pricing !== 'none';
        if (customerId != null && (!customer || customer.id !== customerId || (!existing && !customer.active) || (hasClientTariff && coupons.length))) return { status: 'customer-changed' };
        if (customerId == null && customer) return { status: 'invalid' };
        const savedLines = existing ? JSON.parse(existing.itemsJson) : null;
        for (const [index, line] of lines.entries()) {
          const { productId, variablePrice } = items[index];
          const code = line.code;
          const bulk = typeof productId === 'string' && productId.startsWith('bulk:');
          const manual = line.kitId !== undefined && line.productId.startsWith('manual:');
          const product = !existing && !manual && typeof productId === 'string' && !bulk ? saleProductById.get(productId) : null;
          const protectedPrice = existing ? savedLines[index]?.variablePrice : !manual && (
            product?.variablePrice || (bulk && saleBulkById.get(Number(productId.slice(5)))?.variablePrice) ||
            (code !== null && (saleProductByCode.all(code, code, code).some((match) => match.variablePrice) || saleBulkByBarcode.get(code)?.variablePrice))
          );
          if (!existing && ((coupons.length && Boolean(protectedPrice) !== Boolean(variablePrice)) ||
              (product?.variablePrice && line.cents !== product.priceCents))) return { status: 'invalid' };
          if (protectedPrice) line.variablePrice = true;
          if (!existing && hasClientTariff && Boolean(protectedPrice) !== Boolean(variablePrice)) return { status: 'customer-changed' };
          if (existing) {
            if (savedLines[index]?.catalogProductId) line.catalogProductId = savedLines[index].catalogProductId;
            if (savedLines[index]?.bulkSale) line.bulkSale = true;
          } else if (!manual) {
            if (bulk || (!product && code !== null && saleBulkByBarcode.get(code))) {
              line.bulkSale = true;
            } else {
              const matchingProducts = code === null || product ? [] : saleProductByCode.all(code, code, code);
              const catalogProductId = product?.id ?? (matchingProducts.length === 1 ? matchingProducts[0].id : null);
              if (catalogProductId) line.catalogProductId = catalogProductId;
            }
          }
        }
        if (!existing && ((hasClientTariff && customerPrices(customer, items).some((price, index) => price !== lines[index].cents)) ||
            (customer?.pricing === 'none' && items.some(({ baseCents }) => baseCents !== undefined)))) return { status: 'customer-changed' };
        const itemsJson = JSON.stringify(lines);
        if (!existing && lines.some((line, index) => {
          if (line.productId?.startsWith('bulk:')) {
            const variantId = Number(line.productId.slice(5));
            return !Number.isSafeInteger(variantId) || bulkQuantityMilli(line.quantity) === null ||
              getKitBulkProduct.get(line.kitId, variantId)?.priceCents !== (customer ? items[index].baseCents : line.cents);
          }
          if (!line.productId?.startsWith('manual:')) return false;
          const item = getKitManualProduct.get(line.kitId, line.productId);
          return !item || (item.priceCents ?? 0) !== (customer ? items[index].baseCents : line.cents);
        })) {
          return { status: 'invalid' };
        }
        const currentCoupons = existing
          ? JSON.parse(existing.couponsJson ?? '[]')
          : coupons.map(({ id, kitId }) => {
            const coupon = getCoupon.get(id);
            return coupon && { ...coupon, kitId };
          });
        if (currentCoupons.length !== coupons.length || currentCoupons.some((current, index) =>
          !current || current.id !== coupons[index].id || current.code !== coupons[index].code ||
          current.basisPoints !== coupons[index].basisPoints || current.kitId !== coupons[index].kitId ||
          Boolean(current.stackable) !== coupons[index].stackable)) {
          return { status: 'coupon-changed' };
        }
        const saleCoupons = currentCoupons.filter(({ kitId }) => kitId === undefined);
        const kitCouponIds = new Set(currentCoupons.filter(({ kitId }) => kitId !== undefined).map(({ id }) => id));
        if (saleCoupons.some(({ id }) => kitCouponIds.has(id)) ||
            (saleCoupons.length && currentCoupons.length > 1 && currentCoupons.some(({ stackable }) => !stackable))) {
          return { status: 'coupon-changed' };
        }
        if (!existing && currentCoupons.length) {
          const today = couponDayFormat.format(new Date());
          for (const coupon of currentCoupons) {
            if (!lines.some((line) => !line.variablePrice && (coupon.kitId === undefined || line.kitId === coupon.kitId))) {
              return { status: 'coupon-changed' };
            }
            if (coupon.kitId !== undefined) {
              const kit = getKitCoupon.get(coupon.kitId);
              const expected = listKitProducts.all({ kitId: coupon.kitId });
              const actual = lines.filter(({ kitId }) => kitId === coupon.kitId);
              const quantities = new Map(actual.map(({ productId, quantity }) => [productId, quantity]));
              const multiple = expected.length ? Math.round(quantities.get(expected[0].productId) / expected[0].quantity) : 0;
              if (kit?.couponId !== coupon.id || !Number.isSafeInteger(multiple) || multiple < 1 ||
                  actual.length !== expected.length || expected.some(({ productId, quantity, bulkVariantId }) => {
                    const total = quantity * multiple;
                    return quantities.get(productId) !== (bulkVariantId === null ? total : Math.round(total * 1000) / 1000);
                  })) {
                return { status: 'coupon-changed' };
              }
            }
            const uses = coupon.usageLimit === null ? 0 : countCouponUses.get(coupon.id).uses;
            const availability = couponAvailability(coupon, uses, today);
            if (availability !== 'available') return { status: 'coupon-' + availability };
          }
        }
        const { total, excludedCents, lineTotals } = netSaleAmounts(lines, currentCoupons, totalCents);
        totalCents = total;
        if (currentCoupons.length && totalCents === 0 && paymentMethod !== null) return { status: 'invalid' };
        const cardBase = splitPayment?.card ?? totalCents;
        if (splitPayment && splitPayment.cash + splitPayment.card + splitPayment.transfer !== totalCents) return { status: 'invalid' };
        let protectedCardCents = null;
        if (lines.some((line) => line.paymentMethod !== undefined)) {
          const assigned = { cash: 0, card: 0, transfer: 0 };
          protectedCardCents = 0;
          for (const [index, line] of lines.entries()) {
            if (!line.paymentMethod) return { status: 'invalid' };
            assigned[line.paymentMethod] += lineTotals[index];
            if (line.variablePrice && line.paymentMethod === 'card') protectedCardCents += lineTotals[index];
          }
          if (Object.keys(assigned).some((method) => assigned[method] !== splitPayment[method])) return { status: 'invalid' };
        }
        const recordedCharge = existing?.chargeJson ? JSON.parse(existing.chargeJson) : null;
        const usesCard = paymentMethod === 'card' || splitPayment?.card > 0;
        let settings = existing ? recordedCharge : usesCard ? getCardCharge.get() ?? null : null;
        if (!existing && usesCard && cardBase > 0 && customer?.pricing === 'cost') {
          const customerBasisPoints = purchaseCostCardRate.get()?.rate ?? 500;
          if (customerBasisPoints >= 10000) return { status: 'charge-changed' };
          settings = customerBasisPoints > 0 ? { name: settings?.name ?? 'Cargo por tarjeta', basisPoints: customerBasisPoints,
            payer: 'business', customerBasisPoints } : null;
        }
        if (settings ? (!expectedCharge || settings.name !== expectedCharge.name ||
            settings.basisPoints !== expectedCharge.basisPoints || settings.payer !== expectedCharge.payer ||
            settings.customerBasisPoints !== expectedCharge.customerBasisPoints) : expectedCharge !== null) {
          return { status: 'charge-changed' };
        }
        if (existing) return existing.recordedBy === recordedBy && isDeepStrictEqual(savedLines, lines) && existing.paymentMethod === paymentMethod &&
          existing.cashReceivedCents === cashReceivedCents && existing.paymentsJson === paymentsJson
          ? { status: 'saved', id: existing.id } : { status: 'invalid' };

        const rate = BigInt(settings?.basisPoints ?? 0);
        const card = BigInt(cardBase);
        const denominator = BigInt(totalCents) * 10000n;
        const terminalNetRate = 10000n - rate;
        const surcharge = settings?.customerBasisPoints !== undefined
          ? (card * 10000n + terminalNetRate / 2n) / terminalNetRate - card
          : protectedCardCents !== null ? (BigInt(protectedCardCents) * rate + 5000n) / 10000n
          : denominator > 0n ? (card * BigInt(excludedCents) * rate + denominator / 2n) / denominator : 0n;
        const terminalBase = card + surcharge;
        const fee = (terminalBase * rate + 5000n) / 10000n;
        const chargeCents = Number(fee);
        const customerCents = Number(surcharge);
        const businessCents = chargeCents - customerCents;
        if (!Number.isSafeInteger(Number(terminalBase)) || !Number.isSafeInteger(totalCents + customerCents)) {
          return { status: 'invalid' };
        }
        if (settings && (expectedCharge.customerCents !== undefined || expectedCharge.businessCents !== undefined || customerCents > 0) &&
            (expectedCharge.customerCents !== customerCents || expectedCharge.businessCents !== businessCents)) {
          return { status: 'charge-changed' };
        }
        const adjustedTotal = totalCents - businessCents;
        if (!Number.isSafeInteger(adjustedTotal) || (cashReceivedCents !== null && cashReceivedCents < (splitPayment?.cash ?? adjustedTotal))) return { status: 'invalid' };
        const chargeJson = settings ? JSON.stringify({ ...settings, cents: chargeCents, customerCents, businessCents }) : null;
        const commissionCents = recordedBy === null || customer?.pricing === 'cost' ? null : Number((BigInt(totalCents) * BigInt(commissionBps) + 5000n) / 10000n) || null;
        insertSale.run(requestId, adjustedTotal, lines.length, itemsJson,
          JSON.stringify(getBusinessInfo.get() ?? null), pdfBase64, paymentMethod, chargeJson, coupons.length ? JSON.stringify(currentCoupons.map(({ id, code, basisPoints, stackable, kitId }) => ({ id, code, basisPoints, stackable: Boolean(stackable), kitId }))) : null,
          cashReceivedCents, paymentsJson, recordedBy, commissionCents,
          typeof sellerName === 'string' && sellerName.length <= 120 && !/[\r\n]/.test(sellerName) ? sellerName : null,
          customer ? JSON.stringify(customer) : null);
        const { id } = getSaleByRequest.get(requestId);
        trackProductUnitsSold.run(id);
        if (commissionCents !== null) insertSaleCommission.run(id, commissionCents);
        return { status: 'saved', id };
      });


    },
    listCustomers() { return customers.all(); },
    saveCustomer(id, name, pricing, basisPoints, active) {
      if ((id !== null && !Number.isSafeInteger(id)) || typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
          !['none', 'cost', 'discount'].includes(pricing) || typeof active !== 'boolean' || !Number.isInteger(basisPoints) ||
          (pricing === 'discount' ? basisPoints < 1 || basisPoints > 10000 : basisPoints !== 0)) return 'invalid';
      return transaction(() => {
        const owner = customerByName.get(name.trim());
        if (owner && owner.id !== id) return 'duplicate';
        const values = [name.trim(), pricing, basisPoints, Number(active)];
        return (id === null ? insertCustomer.run(...values, nextCustomerNumber()) : updateCustomer.run(...values, id)).changes ? 'saved' : 'missing';
      });
    },
    quoteCustomerPrices(id, items) {
      if (!Number.isSafeInteger(id) || !Array.isArray(items)) return null;
      const customer = customerById.get(id);
      return customer?.active ? customerPrices(customer, items) : null;
    },
    listPurchases() {
      return listPurchases.all().map(({ itemsJson, ...purchase }) => {
        const items = JSON.parse(itemsJson).map((item) => ({
          ...item, barcode: item.barcode === undefined && item.productId
            ? purchaseProductBarcode.get(item.productId)?.barcode ?? null : item.barcode ?? null,
        }));
        const payments = purchasePayments.all(purchase.id).map(({ requestId, ...payment }) => payment);
        const status = purchase.status === 'received' && purchaseBalance(items, payments) === 0n ? 'paid' : purchase.status;
        return { ...purchase, status, items, payments };
      });
    },
    createPurchase(quotationId, reference) {
      const orderNumber = normalizePurchaseOrderNumber(reference);
      if (!orderNumber) return { status: 'invalid-reference' };
      if (!Number.isSafeInteger(quotationId) || quotationId < 1) return { status: 'missing' };
      return transaction(() => {
        const order = getQuotation.get(quotationId);
        if (!order) return { status: 'missing' };
        if (order.purchaseId !== null) return { status: 'saved', id: order.purchaseId };
        if (order.status !== 'confirmed') return { status: 'unconfirmed' };
        const items = listQuotationItems.all(quotationId);
        if (!items.length || items.some((item) => !item.reviewed || item.unitCostCents === null)) return { status: 'incomplete' };
        const snapshot = items.map(({ id, productId, itemCode, name, unit, quantity, unitCostCents }) => ({
          id, productId, itemCode, name, unit, quantity, unitCostCents, receivedQuantity: 0,
          barcode: productId ? purchaseProductBarcode.get(productId)?.barcode ?? null : null,
        }));
        if (purchaseByOrderNumber.get(orderNumber)) return { status: 'duplicate-reference' };
        const { id } = insertPurchase.get(quotationId, order.name, order.supplierId, order.supplierName, JSON.stringify(snapshot), orderNumber);
        return { status: 'saved', id };
      });
    },
    savePurchaseOrderNumber(id, value) {
      const orderNumber = normalizePurchaseOrderNumber(value);
      if (!Number.isSafeInteger(id) || !orderNumber) return 'invalid';
      return transaction(() => {
        const owner = purchaseByOrderNumber.get(orderNumber);
        if (owner && owner.id !== id) return 'duplicate';
        return updatePurchaseOrderNumber.run(orderNumber, id).changes ? 'saved' : 'missing';
      });
    },
    getPurchasePaymentEvidence(paymentId) {
      return Number.isSafeInteger(paymentId) ? purchasePaymentEvidence.get(paymentId)?.evidence ?? null : null;
    },
    savePurchasePaymentEvidence(paymentId, evidence) {
      if (!Number.isSafeInteger(paymentId) || typeof evidence !== 'string' || !isPhoto(evidence)) return false;
      return setPurchasePaymentEvidence.run(evidence, paymentId).changes === 1;
    },
    recordPurchasePayment(id, requestId, amountCents, method, evidence = null) {
      if (!Number.isSafeInteger(id) || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) ||
          !Number.isSafeInteger(amountCents) || amountCents <= 0 || !['cash', 'card', 'transfer'].includes(method) || !isPhoto(evidence)) return 'invalid';
      return transaction(() => {
        const purchase = getPurchase.get(id);
        if (!purchase || purchase.status !== 'received' || !purchase.orderNumber) return 'unavailable';
        const payments = purchasePayments.all(id);
        const existing = payments.find((payment) => payment.requestId === requestId);
        if (existing) {
          if (existing.amountCents !== amountCents || existing.method !== method) return 'invalid';
          if (evidence !== null && !existing.hasEvidence) setPurchasePaymentEvidence.run(evidence, existing.id);
          return 'saved';
        }
        if (BigInt(amountCents) > purchaseBalance(JSON.parse(purchase.itemsJson), payments)) return 'overbalance';
        insertPurchasePayment.run(id, requestId, amountCents, method, evidence);
        return 'saved';
      });
    },
    savePurchaseReceipt(id, revision, status, received, invoicedCosts, extraItems = []) {
      if (!Number.isSafeInteger(id) || !Number.isSafeInteger(revision) || !['pending', 'received', 'canceled'].includes(status)) return 'invalid';
      return transaction(() => {
        const purchase = getPurchase.get(id);
        if (!purchase || purchase.status !== 'pending' || purchase.revision !== revision) return 'stale';
        const items = JSON.parse(purchase.itemsJson);
        if (status !== 'canceled') {
          if (!Array.isArray(extraItems) || extraItems.length > 100 || extraItems.some((item) =>
            !item || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200 ||
            typeof item.itemCode !== 'string' || item.itemCode.length > 100
          )) return 'invalid';
          let nextId = items.reduce((highest, item) => Math.max(highest, item.id), 0);
          for (const { name, itemCode } of extraItems) {
            items.push({ id: ++nextId, name: name.trim(), itemCode: itemCode.trim() || null, unit: null,
              quantity: 0, unitCostCents: 0, receivedQuantity: 0 });
          }
          if (!Array.isArray(received) || received.length !== items.length || items.some((item, index) =>
            !Number.isSafeInteger(received[index]) || received[index] < item.receivedQuantity
          )) return 'invalid';
          if (extraItems.length && (invoicedCosts === undefined || received.slice(-extraItems.length).some((quantity) => quantity < 1))) return 'invalid';
          if (invoicedCosts !== undefined && (!Array.isArray(invoicedCosts) ||
              invoicedCosts.length !== items.length || !invoicedCosts.every(isPrice))) return 'invalid';
          items.forEach((item, index) => {
            item.receivedQuantity = received[index];
            if (invoicedCosts !== undefined) item.invoicedUnitCostCents = invoicedCosts[index];
          });
        }
        updatePurchaseReceipt.run(status, JSON.stringify(items), id);
        return 'saved';
      });
    },
    listQuotations() {
      return listQuotations.all().map((quotation) => ({ ...quotation }));
    },
    saveQuotation(name, id, supplierId, status) {
      if (typeof name !== 'string' || !name.trim() || (id !== null && (!Number.isSafeInteger(id) || id < 1))) {
        return { status: 'invalid' };
      }
      if (supplierId != null && (!Number.isSafeInteger(supplierId) || supplierId < 1)) return { status: 'invalid' };
      if (status !== undefined && (!['pending', 'confirmed', 'canceled'].includes(status) || (id === null && status !== 'pending'))) {
        return { status: 'invalid' };
      }
      return transaction(() => {
        if (supplierId != null && !getSupplier.get(supplierId)) return { status: 'invalid-supplier' };
        const current = id === null ? null : getQuotation.get(id);
        if (id !== null && !current) return { status: 'missing' };
        if (current?.purchaseId != null) return { status: 'linked-purchase' };
        if (status === 'confirmed') {
          const { itemCount, unreviewed } = quotationReview.get(id);
          if (current.status !== 'confirmed' && (!itemCount || unreviewed)) return { status: 'unreviewed-items' };
        }
        const row = id === null
          ? insertQuotation.get(name.trim(), supplierId ?? null)
          : updateQuotation.get(name.trim(), Number(supplierId !== undefined), supplierId ?? null, status ?? null, id);
        return row ? { status: 'saved', quotation: getQuotation.get(row.id) } : { status: 'missing' };
      });
    },
    deleteQuotation(id) {
      return Number.isSafeInteger(id) && id > 0 && removeQuotation.run(id).changes > 0;
    },
    listBrands() {
      return listBrands.all().map((brand) => ({ ...brand }));
    },
    saveBrand(name, id, photo) {
      if (typeof name !== 'string' || !name.trim() || !isPhoto(photo) ||
        (id !== null && !Number.isSafeInteger(id)) || (id === 1 && name.trim() !== 'Generic')) {
        return 'invalid';
      }
      if (id !== null && !brandById.get(id)) return 'missing';
      const result = id === null ? addBrand.run(name.trim(), photo ?? null) :
        updateBrand.run({ name: name.trim(), id, photo: photo ?? null, replacePhoto: photo === undefined ? 0 : 1 });
      return result.changes ? 'saved' : 'duplicate';
    },
    deleteBrand(id) {
      if (!Number.isSafeInteger(id) || id === 1) return 'invalid';
      if (removeBrand.run(id).changes) return 'deleted';
      return brandById.get(id) ? 'in-use' : 'missing';
    },
    listUnits() {
      return listUnits.all().map(({ name }) => name);
    },
    saveUnit(name, original = null) {
      if (typeof name !== 'string' || (original !== null && typeof original !== 'string')) return 'invalid';
      name = name.trim().normalize('NFC').toLocaleLowerCase('es');
      if (!/^[\p{L}\p{N}][\p{L}\p{N} .-]{0,39}$/u.test(name)) return 'invalid';
      return transaction(() => {
        if (original === null) return createUnit.run(name).changes ? 'saved' : 'duplicate';
        if (!validUnit(original)) return 'missing';
        if (name === original) return 'saved';
        if (validUnit(name)) return 'duplicate';
        renameUnit.run(name, original);
        for (const update of updateUnitReferences) update.run(name, original);
        return 'saved';
      });
    },
    deleteUnit(name) {
      if (typeof name !== 'string') return 'missing';
      return transaction(() => {
        if (unitReferences.some((reference) => reference.get(name))) return 'in-use';
        return deleteUnit.run(name).changes ? 'deleted' : 'missing';
      });
    },
    listCategories() {
      return listCategories.all().map((category) => ({ ...category }));
    },
    saveCategory(name, id) {
      if (typeof name !== 'string' || !name.trim() || (id !== null && (!Number.isSafeInteger(id) || id === 1))) {
        return 'invalid';
      }
      if (id !== null && !categoryById.get(id)) return 'missing';
      const result = id === null ? addCategory.run(name.trim()) : updateCategory.run(name.trim(), id);
      return result.changes ? 'saved' : 'duplicate';
    },
    deleteCategory(id) {
      if (!Number.isSafeInteger(id) || id === 1) return 'invalid';
      if (removeCategory.run(id).changes) return 'deleted';
      return categoryById.get(id) ? 'in-use' : 'missing';
    },
    saveProduct(input, originalCode, expectedRevision) {
      return transaction(() => {
        if (originalCode !== null && expectedRevision !== undefined) {
          const current = byCode.get(originalCode);
          if (!current) return { status: 'missing' };
          if (productRevision(current) !== expectedRevision) return { status: 'stale' };
        }
        return writeProduct(input, originalCode);
      });
    },
    importProducts(rows) {
      return importRows(rows);
    },
    updateProducts(filters, changes, expectedCount) {
      const { brandId, categoryId } = filters ?? {};
      if ((brandId === undefined && categoryId === undefined) ||
        (brandId !== undefined && (!Number.isSafeInteger(brandId) || !brandById.get(brandId))) ||
        (categoryId !== undefined && (!Number.isSafeInteger(categoryId) || !categoryById.get(categoryId))) ||
        !Number.isSafeInteger(expectedCount) || expectedCount < 1 || !changes || typeof changes !== 'object') {
        return { status: 'invalid' };
      }

      const columns = { offerEnabled: 'offer_enabled', offerEndsOn: 'offer_ends_on' };
      const patch = Object.entries(changes);
      if (!patch.length || patch.some(([field, value]) => !Object.hasOwn(columns, field) ||
        (field === 'offerEnabled' ? typeof value !== 'boolean' : value !== null && !isCalendarDate(value)))) {
        return { status: 'invalid' };
      }
      const values = Object.fromEntries(patch.map(([field, value]) => [field, field === 'offerEnabled' ? Number(value) : value]));

      const clauses = [];
      const targets = {};
      if (brandId !== undefined) {
        clauses.push('brand_id = :filterBrand');
        targets.filterBrand = brandId;
      }
      if (categoryId !== undefined) {
        clauses.push('category_id = :filterCategory');
        targets.filterCategory = categoryId;
      }
      const where = clauses.join(' AND ');
      return transaction(() => {
        const { count } = db.prepare('SELECT COUNT(*) AS count FROM products WHERE ' + where).get(targets);
        if (count !== expectedCount) return { status: 'stale' };
        const eligible = values.offerEnabled === 1 ? where + ' AND offer_price_cents IS NOT NULL AND variable_price = 0' : where;
        const assignments = patch.map(([field]) => [columns[field], ':' + field]);
        const set = assignments.map(([column, value]) => column + ' = ' + value).join(', ');
        const differs = assignments.map(([column, value]) => column + ' IS NOT (' + value + ')').join(' OR ');
        const result = db.prepare('UPDATE products SET ' + set + ' WHERE ' + eligible + ' AND (' + differs + ')')
          .run({ ...targets, ...values });
        return { status: 'saved', updated: result.changes };
      });
    },
    getProductUnitsSold(code) {
      if (typeof code !== 'string' || !code.trim()) return null;
      return getProductUnitsSold.get(code)?.units_sold ?? null;
    },
    find(code) {
      const product = byCode.get(code) ?? byBarcode.get(code);
      const matches = product ? [product] : byCaseInsensitiveCode.all(code, code, code);
      if (matches.length !== 1) return null;
      return { ...matches[0], revision: productRevision(matches[0]) };
    },
    assignBarcode(code, barcode) {
      if (typeof code !== 'string' || typeof barcode !== 'string' || !code.trim() || !barcode.trim()) {
        return { status: 'invalid' };
      }
      const value = barcode.trim();
      return transaction(() => {
        if (bulkBarcodeOwner.get(value) || findKitByBarcode.get(value) || byCaseInsensitiveCode.all(value, value, value).some((row) => row.code !== code)) {
          return { status: 'duplicate' };
        }
        const product = setProductBarcode.get(value, code);
        return product ? { status: 'saved', product: { ...product } } : { status: 'unavailable' };
      });
    },
    deleteProduct(code) {
      return remove.run(code).changes > 0;
    },
    listProductPhotos(codes) {
      if (!Array.isArray(codes) || codes.length > 100 || codes.some((code) => typeof code !== 'string')) return [];
      return photosByCode.all(JSON.stringify(codes)).map(({ code, imageKey }) => ({ code, imageKey }));
    },
    listProducts() {
      return list.all().map((product) => ({ ...product }));
    },
    close() {
      db.close();
    },
  };
}

module.exports = { openCatalog };
