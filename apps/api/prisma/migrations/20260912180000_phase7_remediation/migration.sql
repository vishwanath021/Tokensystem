ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS provider_create_status text NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS provider_create_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_create_last_error text,
  ADD COLUMN IF NOT EXISTS provider_create_retry_after timestamptz;

ALTER TABLE payments
  DROP CONSTRAINT IF EXISTS payments_provider_create_status_check;
ALTER TABLE payments
  ADD CONSTRAINT payments_provider_create_status_check
    CHECK (provider_create_status IN ('NOT_STARTED', 'IN_FLIGHT', 'ATTACHED', 'UNCERTAIN', 'FAILED'));

DROP FUNCTION IF EXISTS app.lookup_provider_account_by_id(uuid);

CREATE OR REPLACE FUNCTION app.lookup_provider_account_by_id(
  p_organization_id uuid,
  p_provider_account_id uuid
)
RETURNS TABLE (
  id uuid,
  public_id text,
  organization_id uuid,
  location_id uuid,
  provider text,
  external_merchant_id text,
  secret_ref text,
  status text,
  environment text,
  public_credential_ref text,
  webhook_secret_ref text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  SELECT
    a.id,
    a.public_id,
    a.organization_id,
    a.location_id,
    a.provider,
    a.external_merchant_id,
    a.secret_ref,
    a.status,
    a.environment,
    a.public_credential_ref,
    a.webhook_secret_ref
  FROM public.provider_accounts a
  WHERE a.id = p_provider_account_id
    AND a.organization_id = p_organization_id
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app.lookup_provider_account_by_id(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_provider_account_by_id(uuid, uuid) TO tokensystem_app;
