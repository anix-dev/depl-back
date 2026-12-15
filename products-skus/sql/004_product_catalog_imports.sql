-- Optional metadata table for catalog CSV imports (separate from distributor-report file_imports).
-- Run AFTER depletions master inventory schema. Never deletes existing tables.
BEGIN;
CREATE TABLE IF NOT EXISTS public.product_catalog_imports (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 brand_id bigint REFERENCES public.brands(id) ON DELETE RESTRICT,
 original_filename text NOT NULL,
 s3_bucket text NOT NULL,
 s3_object_key text NOT NULL UNIQUE,
 sha256 text NOT NULL,
 imported_rows integer NOT NULL DEFAULT 0,
 failed_rows integer NOT NULL DEFAULT 0,
 status varchar(24) NOT NULL DEFAULT 'UPLOADED' CHECK(status IN('UPLOADED','PROCESSING','COMPLETED','PARTIAL_SUCCESS','FAILED')),
 error_details jsonb NOT NULL DEFAULT '[]'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,
 created_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
 updated_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
 deleted_by bigint REFERENCES public.users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_catalog_imports_brand_time ON public.product_catalog_imports(brand_id,created_at DESC) WHERE deleted_at IS NULL;
COMMIT;