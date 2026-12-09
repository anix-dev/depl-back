-- Depletions — distributor-scoped inventory & orders (Helmsman-compatible table names)
-- Run after 001_depletion_product_catalog.sql and Distributor Master (distributors, states, state_distributors)
--
-- Relation spine (retail / depletion):
--   distributors → storage_locations → stocks → products → product_lines → suppliers
--   distributors → orders → order_lines → products
--   distributors → distributor_product_mappings → products (file SKU codes)
--
-- On a shared Helmsman DB, tables may already exist — CREATE IF NOT EXISTS + ADD COLUMN only.

BEGIN;

-- ===========================================================================
-- stock_dispositions  (lookup: Held In Bond, Tax Paid, Allocated, …)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.stock_dispositions (
  id                     BIGSERIAL PRIMARY KEY,
  name                   TEXT NOT NULL,
  weight                 INTEGER,
  created_at             TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  applies_to_supplier    BOOLEAN DEFAULT TRUE,
  applies_to_distributor BOOLEAN DEFAULT TRUE,
  supplier_order         INTEGER,
  distributor_order      INTEGER
);

ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS weight INTEGER;
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS applies_to_supplier BOOLEAN DEFAULT TRUE;
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS applies_to_distributor BOOLEAN DEFAULT TRUE;
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS supplier_order INTEGER;
ALTER TABLE public.stock_dispositions ADD COLUMN IF NOT EXISTS distributor_order INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_dispositions_name
  ON public.stock_dispositions (LOWER(BTRIM(name)));

INSERT INTO public.stock_dispositions (name, weight, applies_to_supplier, applies_to_distributor, supplier_order, distributor_order)
SELECT v.name, v.weight, v.applies_to_supplier, v.applies_to_distributor, v.supplier_order, v.distributor_order
FROM (
  VALUES
    ('Held In Bond', 10, TRUE, TRUE, 1, 1),
    ('Tax Paid', 20, TRUE, TRUE, 2, 2),
    ('Allocated', 30, TRUE, TRUE, 3, 3)
) AS v(name, weight, applies_to_supplier, applies_to_distributor, supplier_order, distributor_order)
WHERE NOT EXISTS (
  SELECT 1 FROM public.stock_dispositions sd
  WHERE LOWER(BTRIM(sd.name)) = LOWER(BTRIM(v.name))
);

-- ===========================================================================
-- storage_locations  (warehouse; depletion: owned by distributor)
-- owner_type = 'Distributor', owner_id = distributors.id
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.storage_locations (
  id                   BIGSERIAL PRIMARY KEY,
  name                 TEXT,
  state_id             BIGINT,
  created_at           TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  owner_type           TEXT,
  owner_id             BIGINT,
  monday_id            TEXT,
  contact_name         TEXT,
  contact_email        TEXT,
  orders_email         TEXT,
  status               TEXT,
  contact_phone        TEXT,
  owner_name           TEXT,
  owner_email          TEXT,
  pickup_instructions  TEXT,
  warehouse_location   TEXT
);

ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS state_id BIGINT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS owner_type TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS owner_id BIGINT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS monday_id TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS contact_name TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS contact_email TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS orders_email TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS contact_phone TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS owner_name TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS owner_email TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS pickup_instructions TEXT;
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS warehouse_location TEXT;

CREATE INDEX IF NOT EXISTS idx_storage_locations_owner
  ON public.storage_locations (owner_type, owner_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'storage_locations_state_fk') THEN
    ALTER TABLE public.storage_locations
      ADD CONSTRAINT storage_locations_state_fk
      FOREIGN KEY (state_id) REFERENCES public.states (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ===========================================================================
-- stocks  (qty by SKU + warehouse + disposition)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.stocks (
  id                       BIGSERIAL PRIMARY KEY,
  product_id               BIGINT NOT NULL,
  storage_location_id      BIGINT NOT NULL,
  raw_value                NUMERIC,
  value_as_int             BOOLEAN DEFAULT FALSE,
  stock_disposition_id     BIGINT NOT NULL,
  metadata                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at               TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  deleted_at               TIMESTAMP(6) WITHOUT TIME ZONE,
  distributor_warehouse_id BIGINT
);

ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS product_id BIGINT;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS storage_location_id BIGINT;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS raw_value NUMERIC;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS value_as_int BOOLEAN DEFAULT FALSE;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS stock_disposition_id BIGINT;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.stocks ADD COLUMN IF NOT EXISTS distributor_warehouse_id BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS unique_stocks_record_not_deleted
  ON public.stocks (product_id, storage_location_id, stock_disposition_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_stocks_product_active
  ON public.stocks (product_id)
  WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocks_product_fk') THEN
    ALTER TABLE public.stocks
      ADD CONSTRAINT stocks_product_fk
      FOREIGN KEY (product_id) REFERENCES public.products (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocks_storage_location_fk') THEN
    ALTER TABLE public.stocks
      ADD CONSTRAINT stocks_storage_location_fk
      FOREIGN KEY (storage_location_id) REFERENCES public.storage_locations (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocks_stock_disposition_fk') THEN
    ALTER TABLE public.stocks
      ADD CONSTRAINT stocks_stock_disposition_fk
      FOREIGN KEY (stock_disposition_id) REFERENCES public.stock_dispositions (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ===========================================================================
-- orders  (Helmsman full — 66 columns; depletion scopes by distributor_id)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.orders (
  id                       BIGSERIAL PRIMARY KEY,
  requested_ship_date      TIMESTAMP(6) WITHOUT TIME ZONE,
  actual_ship_date         TIMESTAMP(6) WITHOUT TIME ZONE,
  payment_id               INTEGER,
  distributor_id           BIGINT,
  supplier_id              BIGINT,
  carrier_id               INTEGER,
  initial_notes            TEXT,
  created_at               TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  deleted_at               TIMESTAMP(6) WITHOUT TIME ZONE,
  external_po              TEXT,
  order_date               DATE,
  sales_rep_name           TEXT,
  excise_tax               NUMERIC,
  carrier_name             TEXT,
  freight_terms            TEXT,
  alpha_id                 TEXT,
  distributor_seq_id       BIGINT NOT NULL DEFAULT 0,
  supplier_seq_id          BIGINT NOT NULL DEFAULT 0,
  storage_location_id      BIGINT,
  account_manager_id       BIGINT,
  distributor_warehouse_id BIGINT,
  invoice_date             DATE,
  invoice_due_date         DATE,
  invoice_terms            TEXT,
  last_completed_task_id   INTEGER,
  task_updated_at          TIMESTAMP(6) WITHOUT TIME ZONE,
  type                     TEXT,
  manufacturer_id          BIGINT,
  invoice_paid_date        DATE,
  pallet_count             INTEGER,
  monday_id                TEXT,
  monday_board_id          TEXT,
  distributor_name         TEXT,
  status                   VARCHAR(255),
  status_color             VARCHAR(255),
  order_received_date      DATE,
  shipment_type            TEXT,
  origin                   TEXT,
  destination              TEXT,
  order_no                 TEXT,
  eta                      TEXT,
  licensee                 TEXT,
  account_type             TEXT,
  shipping_status          TEXT,
  total_quantity           NUMERIC,
  subtotal                 NUMERIC,
  product_line_ids         JSONB,
  state                    INTEGER,
  title                    TEXT,
  packaging_types          TEXT,
  shipment_date            DATE,
  status_date              DATE,
  product_line_id          BIGINT,
  pickup_date              DATE,
  ready_date               DATE,
  requested_date           DATE,
  sort_num                 INTEGER,
  scribebase_id            BIGINT,
  shipping_method          TEXT,
  seven_d_outbound_id      TEXT,
  seven_d_invoice_id       TEXT,
  seven_d_sent_at          TIMESTAMPTZ,
  seven_d_status           TEXT,
  seven_d_error            TEXT
);

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS requested_ship_date TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS actual_ship_date TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_id INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS distributor_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS supplier_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS carrier_id INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS initial_notes TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS external_po TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS order_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS sales_rep_name TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS excise_tax NUMERIC;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS carrier_name TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS freight_terms TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS alpha_id TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS distributor_seq_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS supplier_seq_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS storage_location_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS account_manager_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS distributor_warehouse_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS invoice_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS invoice_due_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS invoice_terms TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS last_completed_task_id INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS task_updated_at TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS type TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS manufacturer_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS invoice_paid_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS pallet_count INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS monday_id TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS monday_board_id TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS distributor_name TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status VARCHAR(255);
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status_color VARCHAR(255);
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS order_received_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipment_type TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS origin TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS destination TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS order_no TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS eta TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS licensee TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS account_type TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipping_status TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS total_quantity NUMERIC;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS subtotal NUMERIC;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS product_line_ids JSONB;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS state INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS packaging_types TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipment_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS product_line_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS pickup_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS ready_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS requested_date DATE;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS sort_num INTEGER;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS scribebase_id BIGINT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipping_method TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS seven_d_outbound_id TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS seven_d_invoice_id TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS seven_d_sent_at TIMESTAMPTZ;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS seven_d_status TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS seven_d_error TEXT;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_seven_d_status_check;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_seven_d_status_check
  CHECK (seven_d_status IS NULL OR seven_d_status IN ('pending', 'accepted', 'rejected'));

CREATE UNIQUE INDEX IF NOT EXISTS orders_unique_monday_id
  ON public.orders (monday_id, deleted_at);

CREATE INDEX IF NOT EXISTS idx_orders_distributor_active
  ON public.orders (distributor_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_type_ship_date
  ON public.orders (type, actual_ship_date)
  WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_distributor_fk') THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_distributor_fk
      FOREIGN KEY (distributor_id) REFERENCES public.distributors (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_storage_location_fk') THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_storage_location_fk
      FOREIGN KEY (storage_location_id) REFERENCES public.storage_locations (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_product_line_fk') THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_product_line_fk
      FOREIGN KEY (product_line_id) REFERENCES public.product_lines (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ===========================================================================
-- order_lines
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.order_lines (
  id                   BIGSERIAL PRIMARY KEY,
  order_id             BIGINT NOT NULL,
  product_id           BIGINT NOT NULL,
  quantity             NUMERIC,
  price                NUMERIC,
  storage_location_id  BIGINT,
  line_number          INTEGER,
  product_name         VARCHAR(255),
  weight               INTEGER,
  unit                 TEXT,
  product_line_ids     JSONB,
  barrel_id            BIGINT,
  monday_id            TEXT,
  created_at           TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  deleted_at           TIMESTAMP(6) WITHOUT TIME ZONE
);

ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS order_id BIGINT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS product_id BIGINT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS quantity NUMERIC;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS price NUMERIC;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS storage_location_id BIGINT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS line_number INTEGER;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS product_name VARCHAR(255);
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS weight INTEGER;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS unit TEXT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS product_line_ids JSONB;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS barrel_id BIGINT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS monday_id TEXT;
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.order_lines ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP(6) WITHOUT TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_order_lines_order
  ON public.order_lines (order_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_order_lines_product
  ON public.order_lines (product_id)
  WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_lines_order_fk') THEN
    ALTER TABLE public.order_lines
      ADD CONSTRAINT order_lines_order_fk
      FOREIGN KEY (order_id) REFERENCES public.orders (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_lines_product_fk') THEN
    ALTER TABLE public.order_lines
      ADD CONSTRAINT order_lines_product_fk
      FOREIGN KEY (product_id) REFERENCES public.products (id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_lines_storage_location_fk') THEN
    ALTER TABLE public.order_lines
      ADD CONSTRAINT order_lines_storage_location_fk
      FOREIGN KEY (storage_location_id) REFERENCES public.storage_locations (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON TABLE public.stock_dispositions IS 'Inventory bucket labels (Helmsman); filter applies_to_distributor for depletion UI.';
COMMENT ON TABLE public.storage_locations IS 'Warehouse; depletion links distributor via owner_type=Distributor, owner_id=distributors.id.';
COMMENT ON TABLE public.stocks IS 'On-hand by products.id (SKU) at storage_location + disposition.';
COMMENT ON TABLE public.orders IS 'Depletion orders: primary scope distributor_id (retail sell-through).';
COMMENT ON TABLE public.order_lines IS 'Line items: order_id + product_id (SKU).';

COMMIT;