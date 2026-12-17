-- Bulk import review: store parsed preview on product_catalog_imports before commit.
BEGIN;

ALTER TABLE public.product_catalog_imports
  DROP CONSTRAINT IF EXISTS product_catalog_imports_status_check;

ALTER TABLE public.product_catalog_imports
  ADD CONSTRAINT product_catalog_imports_status_check
  CHECK (
    status IN (
      'UPLOADED',
      'PROCESSING',
      'PENDING_REVIEW',
      'COMPLETED',
      'PARTIAL_SUCCESS',
      'FAILED',
      'CANCELLED'
    )
  );

ALTER TABLE public.product_catalog_imports
  ADD COLUMN IF NOT EXISTS preview_payload jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.product_catalog_imports
  ADD COLUMN IF NOT EXISTS preview_summary jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMIT;