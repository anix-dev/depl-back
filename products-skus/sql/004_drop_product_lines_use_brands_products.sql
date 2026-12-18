-- Flatten catalog: brands → products (SKU). Stop using product_lines.
-- Safe on live depletion DB: products already have brand_id (nearly all rows).

BEGIN;

-- Ensure products.brand_id exists and is indexed
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS brand_id BIGINT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'brands'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'brand_id'
  ) THEN
    ALTER TABLE public.products
      DROP CONSTRAINT IF EXISTS products_brand_id_fkey;
    ALTER TABLE public.products
      ADD CONSTRAINT products_brand_id_fkey
      FOREIGN KEY (brand_id) REFERENCES public.brands (id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_products_brand_id
  ON public.products (brand_id)
  WHERE deleted_at IS NULL;

-- Backfill brand_id from product_lines when missing
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'product_lines'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'product_lines'
      AND column_name = 'brand_id'
  ) THEN
    UPDATE public.products p
    SET brand_id = pl.brand_id,
        updated_at = NOW()
    FROM public.product_lines pl
    WHERE p.product_line_id = pl.id
      AND p.brand_id IS NULL
      AND pl.brand_id IS NOT NULL;
  END IF;
END $$;

-- Detach products from product_lines
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_product_line_id_fkey;

UPDATE public.products
SET product_line_id = NULL,
    updated_at = NOW()
WHERE product_line_id IS NOT NULL;

-- Soft-retire product_lines (keep table for history; app no longer reads/writes it)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'product_lines'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'product_lines'
        AND column_name = 'deleted_at'
    ) THEN
      UPDATE public.product_lines
      SET deleted_at = COALESCE(deleted_at, NOW()),
          updated_at = NOW()
      WHERE deleted_at IS NULL;
    END IF;
    COMMENT ON TABLE public.product_lines IS
      'DEPRECATED — use brands + products. Soft-retired; do not write new rows.';
  END IF;
END $$;

COMMENT ON TABLE public.products IS
  'Sellable SKU under brands.id (name, sku_code, size_value, units_per_case).';

COMMIT;

-- Optional hard drop (run manually only if nothing else references product_lines):
-- DROP TABLE IF EXISTS public.product_lines CASCADE;
