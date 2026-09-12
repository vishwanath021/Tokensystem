CREATE OR REPLACE FUNCTION app.lookup_provider_account_by_id(p_id uuid)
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
  WHERE a.id = p_id
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app.lookup_provider_account_by_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_provider_account_by_id(uuid) TO tokensystem_app;
