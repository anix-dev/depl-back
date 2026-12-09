-- Products & SKUs — Helmsman-aligned schema (same table + column names as salesman DB)
-- See ../TABLE_MAPPING.md
--
-- Greenfield: creates product_lines, products, distributor_product_mappings
-- Existing Helmsman DB: CREATE IF NOT EXISTS no-ops; ADD COLUMN IF NOT EXISTS backfills gaps

BEGIN;

-- ===========================================================================
-- product_lines  (14 columns as Helmsman Brands / product line board)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.product_lines (
  id                BIGSERIAL PRIMARY KEY,
  name              TEXT,
  description       TEXT,
  created_at        TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  beverage_type_id  INTEGER,
  supplier_id       BIGINT,
  alpha_id          TEXT,
  monday_id         TEXT,
  account_manager   TEXT,
  status            TEXT,
  country           TEXT,
  ttb_categories    TEXT,
  warehouse_type    TEXT NOT NULL DEFAULT 'partner'
);

ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS beverage_type_id INTEGER;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS supplier_id BIGINT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS alpha_id TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS monday_id TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS account_manager TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS ttb_categories TEXT;
ALTER TABLE public.product_lines ADD COLUMN IF NOT EXISTS warehouse_type TEXT;

UPDATE public.product_lines SET warehouse_type = 'partner' WHERE warehouse_type IS NULL;
ALTER TABLE public.product_lines ALTER COLUMN warehouse_type SET DEFAULT 'partner';

ALTER TABLE public.product_lines
  DROP CONSTRAINT IF EXISTS product_lines_warehouse_type_check;
ALTER TABLE public.product_lines
  ADD CONSTRAINT product_lines_warehouse_type_check
  CHECK (warehouse_type IN ('partner', 'external'));

CREATE INDEX IF NOT EXISTS idx_product_lines_supplier
  ON public.product_lines (supplier_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_product_lines_supplier_alpha
  ON public.product_lines (supplier_id, LOWER(BTRIM(alpha_id)))
  WHERE alpha_id IS NOT NULL AND BTRIM(alpha_id) <> '';

-- Helmsman: product_lines belong to suppliers (brand workspace)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'suppliers'
  ) THEN
    ALTER TABLE public.product_lines
      DROP CONSTRAINT IF EXISTS product_lines_supplier_id_fkey;
    ALTER TABLE public.product_lines
      ADD CONSTRAINT product_lines_supplier_id_fkey
      FOREIGN KEY (supplier_id) REFERENCES public.suppliers (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ===========================================================================
-- products  (55 columns — Helmsman Items / sellable SKU)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.products (
  id                              BIGSERIAL PRIMARY KEY,
  name                            TEXT,
  description                     TEXT,
  price                           NUMERIC,
  size                            TEXT,
  archived_by_user_id             INTEGER,
  archived_at                     TIMESTAMP(6) WITHOUT TIME ZONE,
  deleted_at                      TIMESTAMP(6) WITHOUT TIME ZONE,
  created_at                      TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at                      TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW(),
  abv                             NUMERIC,
  product_line_id                 BIGINT,
  on_hand                         NUMERIC,
  set_aside                       NUMERIC,
  sold                            NUMERIC,
  returned                        NUMERIC,
  incoming_shipped                NUMERIC,
  incoming_ordered                NUMERIC,
  upc_code                        TEXT,
  scc_code                        TEXT,
  size_units                      TEXT,
  units_per_case                  NUMERIC,
  unit_height                     NUMERIC,
  unit_width                      NUMERIC,
  unit_length                     NUMERIC,
  unit_weight                     NUMERIC,
  unit_units                      TEXT,
  case_height                     NUMERIC,
  case_width                      NUMERIC,
  case_length                     NUMERIC,
  case_weight                     NUMERIC,
  case_units                      TEXT,
  fob                             NUMERIC,
  cost_without_excise_tax         NUMERIC,
  cost_without_excise_tax_currency TEXT,
  cbma                            BOOLEAN,
  layers_per_pallet               NUMERIC,
  cases_per_layer                 NUMERIC,
  cases_per_pallet                NUMERIC,
  beverage_type_id                INTEGER,
  packaging_material_id           INTEGER,
  closure                         TEXT,
  nap_price                       NUMERIC,
  nap_price_currency              TEXT,
  case_weight_units               TEXT,
  unit_weight_units               TEXT,
  alpha_id                        TEXT,
  country_of_origin_id            BIGINT,
  manufacturer_id                 BIGINT,
  formula_id                      INTEGER,
  monday_id                       VARCHAR,
  uom                             VARCHAR,
  scribebase_id                   TEXT,
  assistant_synced_at             TIMESTAMPTZ,
  inventory_label                 TEXT
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS price NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS size TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS archived_by_user_id INTEGER;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP(6) WITHOUT TIME ZONE;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(6) WITHOUT TIME ZONE NOT NULL DEFAULT NOW();
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS abv NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS product_line_id BIGINT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS on_hand NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS set_aside NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS sold NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS returned NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS incoming_shipped NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS incoming_ordered NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS upc_code TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS scc_code TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS size_units TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS units_per_case NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_height NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_width NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_length NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_weight NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_units TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_height NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_width NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_length NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_weight NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_units TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS fob NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cost_without_excise_tax NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cost_without_excise_tax_currency TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cbma BOOLEAN;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS layers_per_pallet NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cases_per_layer NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cases_per_pallet NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS beverage_type_id INTEGER;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS packaging_material_id INTEGER;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS closure TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS nap_price NUMERIC;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS nap_price_currency TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS case_weight_units TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS unit_weight_units TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS alpha_id TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS country_of_origin_id BIGINT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS manufacturer_id BIGINT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS formula_id INTEGER;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS monday_id VARCHAR;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS uom VARCHAR;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS scribebase_id TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS assistant_synced_at TIMESTAMPTZ;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS inventory_label TEXT;

CREATE INDEX IF NOT EXISTS idx_products_product_line_id
  ON public.products (product_line_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_products_assistant_synced_at
  ON public.products (assistant_synced_at)
  WHERE assistant_synced_at IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_products_scribebase_active
  ON public.products (LOWER(BTRIM(scribebase_id)))
  WHERE deleted_at IS NULL
    AND scribebase_id IS NOT NULL
    AND BTRIM(scribebase_id) <> '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_product_line_id_fkey'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_product_line_id_fkey
      FOREIGN KEY (product_line_id) REFERENCES public.product_lines (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ===========================================================================
-- distributor_product_mappings  (Depletions UI: Distributor Aliases)
-- Helmsman pattern: ankaa_product_mappings
-- ===========================================================================
CREATE TABLE IF NOT EXISTS public.distributor_product_mappings (
  id               BIGSERIAL PRIMARY KEY,
  product_id       BIGINT NOT NULL,
  distributor_id   BIGINT NOT NULL,
  state_id         BIGINT NOT NULL,
  source_sku_code  VARCHAR(255) NOT NULL,
  source_label     TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMPTZ
);

ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS source_label TEXT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'distributor_product_mappings_product_fk'
  ) THEN
    ALTER TABLE public.distributor_product_mappings
      ADD CONSTRAINT distributor_product_mappings_product_fk
      FOREIGN KEY (product_id) REFERENCES public.products (id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'distributor_product_mappings_distributor_fk'
  ) THEN
    ALTER TABLE public.distributor_product_mappings
      ADD CONSTRAINT distributor_product_mappings_distributor_fk
      FOREIGN KEY (distributor_id) REFERENCES public.distributors (id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'distributor_product_mappings_state_fk'
  ) THEN
    ALTER TABLE public.distributor_product_mappings
      ADD CONSTRAINT distributor_product_mappings_state_fk
      FOREIGN KEY (state_id) REFERENCES public.states (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_dpm_product_dist_state_active
  ON public.distributor_product_mappings (product_id, distributor_id, state_id)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_dpm_dist_state_source_active
  ON public.distributor_product_mappings (
    distributor_id,
    state_id,
    LOWER(BTRIM(source_sku_code))
  )
  WHERE deleted_at IS NULL;

COMMENT ON TABLE public.product_lines IS 'Helmsman brand / product line (Depletions Catalog product).';
COMMENT ON TABLE public.products IS 'Helmsman sellable SKU (Depletions SKU Variants).';
COMMENT ON TABLE public.distributor_product_mappings IS 'Depletions distributor source SKU → products.id.';

COMMIT;