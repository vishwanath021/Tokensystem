-- Phase 5 remediation: WS tickets + kitchen provisioning failure backoff.

CREATE TABLE kitchen_provisioning_failures (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL,
    restaurant_id UUID NOT NULL,
    location_id UUID NOT NULL,
    order_id UUID NOT NULL,
    attempt_count INT NOT NULL,
    last_attempt_at TIMESTAMPTZ(6) NOT NULL,
    next_retry_at TIMESTAMPTZ(6) NOT NULL,
    last_error_code TEXT NOT NULL,
    CONSTRAINT kitchen_provisioning_failures_attempt_positive CHECK (attempt_count > 0)
);

CREATE UNIQUE INDEX kitchen_provisioning_failures_order_id_key
  ON kitchen_provisioning_failures (order_id);
CREATE UNIQUE INDEX kitchen_provisioning_failures_order_id_organization_id_key
  ON kitchen_provisioning_failures (order_id, organization_id);
CREATE UNIQUE INDEX kitchen_provisioning_failures_id_organization_id_key
  ON kitchen_provisioning_failures (id, organization_id);
CREATE INDEX kitchen_provisioning_failures_organization_id_idx
  ON kitchen_provisioning_failures (organization_id);
CREATE INDEX kitchen_provisioning_failures_next_retry_at_idx
  ON kitchen_provisioning_failures (next_retry_at);

ALTER TABLE kitchen_provisioning_failures
  ADD CONSTRAINT kitchen_provisioning_failures_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE kitchen_provisioning_failures
  ADD CONSTRAINT kitchen_provisioning_failures_location_tenant_fkey
  FOREIGN KEY (location_id, organization_id, restaurant_id)
  REFERENCES locations(id, organization_id, restaurant_id)
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE kitchen_provisioning_failures
  ADD CONSTRAINT kitchen_provisioning_failures_order_tenant_fkey
  FOREIGN KEY (order_id, organization_id)
  REFERENCES orders(id, organization_id)
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE device_ws_tickets (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL,
    location_id UUID NOT NULL,
    device_id UUID NOT NULL,
    device_type TEXT NOT NULL,
    purpose TEXT NOT NULL,
    station_id UUID,
    ticket_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ(6) NOT NULL,
    consumed_at TIMESTAMPTZ(6),
    created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT device_ws_tickets_purpose_check CHECK (purpose IN ('KITCHEN_WS', 'TOKEN_DISPLAY_WS'))
);

CREATE UNIQUE INDEX device_ws_tickets_ticket_hash_key ON device_ws_tickets (ticket_hash);
CREATE UNIQUE INDEX device_ws_tickets_id_organization_id_key ON device_ws_tickets (id, organization_id);
CREATE INDEX device_ws_tickets_organization_id_idx ON device_ws_tickets (organization_id);
CREATE INDEX device_ws_tickets_expires_at_idx ON device_ws_tickets (expires_at);

ALTER TABLE device_ws_tickets
  ADD CONSTRAINT device_ws_tickets_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE device_ws_tickets
  ADD CONSTRAINT device_ws_tickets_location_id_fkey
  FOREIGN KEY (location_id) REFERENCES locations(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE device_ws_tickets
  ADD CONSTRAINT device_ws_tickets_device_id_fkey
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE kitchen_provisioning_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen_provisioning_failures FORCE ROW LEVEL SECURITY;
ALTER TABLE device_ws_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_ws_tickets FORCE ROW LEVEL SECURITY;

CREATE POLICY kitchen_provisioning_failures_tenant ON kitchen_provisioning_failures
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());
CREATE POLICY device_ws_tickets_tenant ON device_ws_tickets
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON kitchen_provisioning_failures, device_ws_tickets TO tokensystem_app;

CREATE OR REPLACE FUNCTION app.lookup_device_ws_ticket_by_hash(p_ticket_hash text)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  location_id uuid,
  device_id uuid,
  device_type text,
  purpose text,
  station_id uuid,
  expires_at timestamptz,
  consumed_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT t.id, t.organization_id, t.location_id, t.device_id, t.device_type, t.purpose,
         t.station_id, t.expires_at, t.consumed_at
  FROM device_ws_tickets t
  WHERE t.ticket_hash = p_ticket_hash
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app.lookup_device_ws_ticket_by_hash(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_device_ws_ticket_by_hash(text) TO tokensystem_app;

DROP FUNCTION IF EXISTS app.list_unprovisioned_kitchen_orders(interval);
DROP FUNCTION IF EXISTS app.list_unprovisioned_kitchen_orders(interval, timestamptz, uuid, integer);

CREATE OR REPLACE FUNCTION app.list_unprovisioned_kitchen_orders(
  p_older interval,
  p_now timestamptz,
  p_after_confirmed_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50
)
RETURNS TABLE (id uuid, organization_id uuid, confirmed_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT o.id, o.organization_id, o.confirmed_at
  FROM orders o
  INNER JOIN tokens t ON t.order_id = o.id AND t.organization_id = o.organization_id
  INNER JOIN payments p ON p.order_id = o.id AND p.organization_id = o.organization_id AND p.status = 'SUCCEEDED'
  LEFT JOIN kitchen_provisionings kp ON kp.order_id = o.id
  LEFT JOIN kitchen_provisioning_failures f ON f.order_id = o.id
  WHERE o.status IN ('CONFIRMED', 'PREPARING')
    AND kp.id IS NULL
    AND o.confirmed_at IS NOT NULL
    AND o.confirmed_at <= p_now - p_older
    AND (f.next_retry_at IS NULL OR f.next_retry_at <= p_now)
    AND (
      p_after_confirmed_at IS NULL
      OR (o.confirmed_at, o.id) > (p_after_confirmed_at, p_after_id)
    )
  ORDER BY o.confirmed_at ASC, o.id ASC
  LIMIT GREATEST(1, LEAST(p_limit, 100))
$$;

REVOKE ALL ON FUNCTION app.list_unprovisioned_kitchen_orders(interval, timestamptz, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_unprovisioned_kitchen_orders(interval, timestamptz, timestamptz, uuid, integer) TO tokensystem_app;
