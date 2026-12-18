-- Product catalog import: durable staging, mapping profiles, AI audit, publish idempotency.
-- Additive only. Safe to run after 004/005.
BEGIN;

ALTER TABLE public.product_catalog_imports
  ADD COLUMN IF NOT EXISTS stage varchar(48) NOT NULL DEFAULT 'UPLOADED',
  ADD COLUMN IF NOT EXISTS preview_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS mapping_version integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rules_version varchar(32) NOT NULL DEFAULT '1',
  ADD COLUMN IF NOT EXISTS configuration_version varchar(32) NOT NULL DEFAULT '1',
  ADD COLUMN IF NOT EXISTS source_profile_signature text,
  ADD COLUMN IF NOT EXISTS selected_sheet_name text,
  ADD COLUMN IF NOT EXISTS selected_brand_id bigint REFERENCES public.brands(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS failure_code varchar(64),
  ADD COLUMN IF NOT EXISTS header_mapping jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS mapping_review_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ai_coverage jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.product_catalog_import_rows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id bigint NOT NULL REFERENCES public.product_catalog_imports(id) ON DELETE CASCADE,
  source_row_id text NOT NULL,
  sheet_name text,
  physical_row_number integer NOT NULL,
  raw_cells jsonb NOT NULL DEFAULT '{}'::jsonb,
  mapped_row jsonb NOT NULL DEFAULT '{}'::jsonb,
  normalized_row jsonb NOT NULL DEFAULT '{}'::jsonb,
  group_key text,
  matched_product_id bigint,
  row_classification varchar(24) NOT NULL DEFAULT 'ERROR',
  classification_reason_code varchar(64),
  classification_messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  field_changes jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_state varchar(24) NOT NULL DEFAULT 'NOT_REQUIRED',
  verification_state varchar(24) NOT NULL DEFAULT 'NOT_REQUIRED',
  publish_outcome varchar(32),
  row_revision integer NOT NULL DEFAULT 1,
  selected_for_publish boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_catalog_import_row_source UNIQUE (import_id, source_row_id)
);

CREATE INDEX IF NOT EXISTS ix_catalog_import_rows_job_class
  ON public.product_catalog_import_rows (import_id, row_classification);
CREATE INDEX IF NOT EXISTS ix_catalog_import_rows_job_review
  ON public.product_catalog_import_rows (import_id, review_state, verification_state);

CREATE TABLE IF NOT EXISTS public.product_catalog_mapping_profiles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  brand_id bigint NOT NULL REFERENCES public.brands(id) ON DELETE CASCADE,
  source_signature text NOT NULL,
  header_mapping jsonb NOT NULL DEFAULT '[]'::jsonb,
  version integer NOT NULL DEFAULT 1,
  approved_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_mapping_profile_brand_sig_ver UNIQUE (brand_id, source_signature, version)
);

CREATE TABLE IF NOT EXISTS public.product_catalog_ai_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id bigint REFERENCES public.product_catalog_imports(id) ON DELETE CASCADE,
  task_type varchar(48) NOT NULL,
  provider varchar(32) NOT NULL,
  model_requested varchar(128),
  model_actual varchar(128),
  prompt_version varchar(32),
  schema_version varchar(32) NOT NULL DEFAULT '1',
  request_digest text,
  response_redacted jsonb,
  validated_output jsonb,
  token_usage jsonb,
  latency_ms integer,
  estimated_cost_usd numeric(12,6),
  attempt integer NOT NULL DEFAULT 1,
  result_status varchar(24) NOT NULL DEFAULT 'PENDING',
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_catalog_ai_runs_import ON public.product_catalog_ai_runs (import_id, task_type);

CREATE TABLE IF NOT EXISTS public.product_catalog_ai_findings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_row_id bigint REFERENCES public.product_catalog_import_rows(id) ON DELETE CASCADE,
  ai_run_id bigint REFERENCES public.product_catalog_ai_runs(id) ON DELETE SET NULL,
  role varchar(16) NOT NULL,
  field_name text,
  issue_code varchar(64),
  severity varchar(16),
  original_value text,
  proposed_value text,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  verification_status varchar(24) NOT NULL DEFAULT 'PENDING',
  decision varchar(16),
  decided_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.product_catalog_publish_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id bigint NOT NULL REFERENCES public.product_catalog_imports(id) ON DELETE CASCADE,
  idempotency_key varchar(128) NOT NULL,
  request_digest text NOT NULL,
  preview_revision integer NOT NULL,
  actor_id bigint REFERENCES public.users(id) ON DELETE SET NULL,
  outcome varchar(32) NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_catalog_publish_idempotency UNIQUE (import_id, idempotency_key)
);

COMMIT;