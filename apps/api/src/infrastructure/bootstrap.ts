import type { PrismaClient } from "@prisma/client";

/**
 * Narrow SECURITY DEFINER lookups used before TenantContext exists.
 * These do not disable RLS globally. See docs/multi-tenancy.md and ADR 0017.
 * This object is not a generic query interface — only the named lookups exist.
 */

export type BootstrapOrganization = { id: string; name: string; slug: string; status: string };

export type BootstrapProviderAccount = {
  id: string;
  public_id: string;
  organization_id: string;
  location_id: string | null;
  provider: string;
  external_merchant_id: string;
  secret_ref: string;
  status: string;
  environment?: string;
  public_credential_ref?: string | null;
  webhook_secret_ref?: string | null;
};

export type BootstrapSession = {
  id: string;
  organization_id: string;
  user_id: string;
  expires_at: Date;
  revoked_at: Date | null;
};

export type BootstrapDeviceTenant = {
  id: string;
  organization_id: string;
  location_id: string;
  status: string;
};

export type BootstrapLocationTenant = {
  id: string;
  organization_id: string;
  restaurant_id: string;
  timezone: string;
  status: string;
};

export type BootstrapCatalogSession = {
  id: string;
  organization_id: string;
  location_id: string;
  expires_at: Date;
};

export type BootstrapOrderAccess = {
  id: string;
  organization_id: string;
  location_id: string;
  order_id: string;
  expires_at: Date;
  revoked_at: Date | null;
};

export type BootstrapDeviceWsTicket = {
  id: string;
  organization_id: string;
  location_id: string;
  device_id: string;
  device_type: string;
  purpose: string;
  station_id: string | null;
  expires_at: Date;
  consumed_at: Date | null;
};

export type BootstrapPairingCode = {
  id: string;
  organization_id: string;
  location_id: string;
  device_type: string;
  name: string;
  expires_at: Date;
  redeemed_at: Date | null;
  created_by_user_id: string;
};

export interface BootstrapLookups {
  lookupOrganizationBySlug(slug: string): Promise<BootstrapOrganization | null>;
  lookupProviderAccountByPublicId(publicId: string): Promise<BootstrapProviderAccount | null>;
  lookupStaffSessionByTokenHash(tokenHash: string): Promise<BootstrapSession | null>;
  lookupDeviceTenantById(deviceId: string): Promise<BootstrapDeviceTenant | null>;
  lookupPairingCodeByHash(codeHash: string): Promise<BootstrapPairingCode | null>;
  lookupDeviceWsTicketByHash(ticketHash: string): Promise<BootstrapDeviceWsTicket | null>;
  lookupLocationTenantById(locationId: string): Promise<BootstrapLocationTenant | null>;
  lookupCatalogSessionByTokenHash(tokenHash: string): Promise<BootstrapCatalogSession | null>;
  lookupOrderAccessByTokenHash(tokenHash: string): Promise<BootstrapOrderAccess | null>;
}

/** Closed SECURITY DEFINER lookup set used before a tenant transaction exists (login, pairing, device HMAC, WS tickets). */
export function createBootstrapLookups(prisma: PrismaClient): BootstrapLookups {
  return {
    async lookupOrganizationBySlug(slug: string) {
      const rows = await prisma.$queryRaw<BootstrapOrganization[]>`
        SELECT id, name, slug, status FROM app.lookup_organization_by_slug(${slug})
      `;
      return rows[0] ?? null;
    },
    async lookupProviderAccountByPublicId(publicId: string) {
      const rows = await prisma.$queryRaw<BootstrapProviderAccount[]>`
        SELECT * FROM app.lookup_provider_account_by_public_id(${publicId})
      `;
      return rows[0] ?? null;
    },
    async lookupStaffSessionByTokenHash(tokenHash: string) {
      const rows = await prisma.$queryRaw<BootstrapSession[]>`
        SELECT id, organization_id, user_id, expires_at, revoked_at
        FROM app.lookup_staff_session_by_token_hash(${tokenHash})
      `;
      return rows[0] ?? null;
    },
    async lookupDeviceTenantById(deviceId: string) {
      const rows = await prisma.$queryRaw<BootstrapDeviceTenant[]>`
        SELECT id, organization_id, location_id, status
        FROM app.lookup_device_tenant_by_id(${deviceId}::uuid)
      `;
      return rows[0] ?? null;
    },
    async lookupPairingCodeByHash(codeHash: string) {
      const rows = await prisma.$queryRaw<BootstrapPairingCode[]>`
        SELECT * FROM app.lookup_pairing_code_by_hash(${codeHash})
      `;
      return rows[0] ?? null;
    },
    async lookupDeviceWsTicketByHash(ticketHash: string) {
      const rows = await prisma.$queryRaw<BootstrapDeviceWsTicket[]>`
        SELECT id, organization_id, location_id, device_id, device_type, purpose,
               station_id, expires_at, consumed_at
        FROM app.lookup_device_ws_ticket_by_hash(${ticketHash})
      `;
      return rows[0] ?? null;
    },
    async lookupLocationTenantById(locationId: string) {
      const rows = await prisma.$queryRaw<BootstrapLocationTenant[]>`
        SELECT id, organization_id, restaurant_id, timezone, status
        FROM app.lookup_location_tenant_by_id(${locationId}::uuid)
      `;
      return rows[0] ?? null;
    },
    async lookupCatalogSessionByTokenHash(tokenHash: string) {
      const rows = await prisma.$queryRaw<BootstrapCatalogSession[]>`
        SELECT id, organization_id, location_id, expires_at
        FROM app.lookup_catalog_session_by_token_hash(${tokenHash})
      `;
      return rows[0] ?? null;
    },
    async lookupOrderAccessByTokenHash(tokenHash: string) {
      const rows = await prisma.$queryRaw<BootstrapOrderAccess[]>`
        SELECT id, organization_id, location_id, order_id, expires_at, revoked_at
        FROM app.lookup_order_access_by_token_hash(${tokenHash})
      `;
      return rows[0] ?? null;
    },
  };
}
