-- Brand ↔ distributor coverage (product save UI) + depletion alias column names
-- Safe on greenfield and Helmsman-shared DB (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS)

BEGIN;

CREATE TABLE IF NOT EXISTS public.brand_distributors (
  id               BIGSERIAL PRIMARY KEY,
  brand_id         BIGINT NOT NULL,
  distributor_id   BIGINT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMPTZ,
  created_by       BIGINT,
  updated_by       BIGINT,
  deleted_by       BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_distributors_pair_active
  ON public.brand_distributors (brand_id, distributor_id)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.brand_distributor_states (
  id                    BIGSERIAL PRIMARY KEY,
  brand_distributor_id  BIGINT NOT NULL,
  state_distributor_id  BIGINT NOT NULL,
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at            TIMESTAMPTZ,
  created_by            BIGINT,
  updated_by            BIGINT,
  deleted_by            BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_dist_state_active
  ON public.brand_distributor_states (brand_distributor_id, state_distributor_id)
  WHERE deleted_at IS NULL;

ALTER TABLE public.brand_distributor_states ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS distributor_sku TEXT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS distributor_product_name TEXT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS mapping_status TEXT DEFAULT 'PENDING';
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS approved_by BIGINT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS created_by BIGINT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS updated_by BIGINT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS deleted_by BIGINT;
ALTER TABLE public.distributor_product_mappings ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;

-- Helmsman uses source_sku_code / source_label; depletion UI uses distributor_sku / distributor_product_name.
-- Backfill only when both naming styles exist (skip on depletion-only DBs).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'source_sku_code'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'distributor_sku'
  ) THEN
    UPDATE public.distributor_product_mappings
    SET distributor_sku = source_sku_code
    WHERE distributor_sku IS NULL AND source_sku_code IS NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'source_label'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'distributor_product_name'
  ) THEN
    UPDATE public.distributor_product_mappings
    SET distributor_product_name = source_label
    WHERE distributor_product_name IS NULL AND source_label IS NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'source_sku_code'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
      AND column_name = 'distributor_sku'
  ) THEN
    UPDATE public.distributor_product_mappings
    SET source_sku_code = distributor_sku
    WHERE (source_sku_code IS NULL OR BTRIM(source_sku_code) = '')
      AND distributor_sku IS NOT NULL AND BTRIM(distributor_sku) <> '';
  END IF;
END $$;

COMMIT;