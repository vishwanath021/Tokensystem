ALTER TABLE provider_accounts
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'TEST',
  ADD COLUMN IF NOT EXISTS public_credential_ref text,
  ADD COLUMN IF NOT EXISTS webhook_secret_ref text;

ALTER TABLE provider_accounts
  DROP CONSTRAINT IF EXISTS provider_accounts_environment_check;
ALTER TABLE provider_accounts
  ADD CONSTRAINT provider_accounts_environment_check
  CHECK (environment IN ('TEST', 'LIVE'));

DROP FUNCTION IF EXISTS app.lookup_provider_account_by_public_id(text);

CREATE FUNCTION app.lookup_provider_account_by_public_id(p_public_id text)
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
SET search_path = public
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
  FROM provider_accounts a
  WHERE a.public_id = p_public_id
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app.lookup_provider_account_by_public_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_provider_account_by_public_id(text) TO tokensystem_app;

CREATE OR REPLACE FUNCTION app.list_pending_upi_for_reconciliation(p_older interval)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT p.id, p.organization_id
  FROM payments p
  WHERE p.method = 'UPI'
    AND p.status IN ('CREATED', 'PENDING')
    AND (p.provider_payment_id IS NOT NULL OR p.provider_order_id IS NOT NULL)
    AND p.created_at <= clock_timestamp() - p_older
  LIMIT 100
$$;
