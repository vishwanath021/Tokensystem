/**
 * Staff admin UI for locations, menu, devices, capabilities, and kitchen stations/routes.
 * All writes go through staff-cookie APIs; this file does not own pricing or payment success.
 */
import { useEffect, useState } from "react";

interface LocationRow {
  id: string;
  name: string;
  timezone: string;
}

interface MenuSummary {
  id: string;
  name: string;
  status: string;
  version: number;
}

interface MenuDetail {
  id: string;
  name: string;
  status: string;
  version: number;
  schedules: Array<{ id: string; name: string; startTime: string; endTime: string; daysOfWeek: number[]; isActive: boolean }>;
  categories: Array<{
    id: string;
    name: string;
    items: Array<{
      id: string;
      name: string;
      basePricePaise: string;
      isSoldOut: boolean;
      variants: Array<{ id: string; name: string; pricePaise: string }>;
    }>;
  }>;
}

interface TaxRate {
  id: string;
  code: string;
  name: string;
  rateBps: number;
}

interface KitchenStation {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
}

interface KitchenRoute {
  id: string;
  itemCatalogKey: string;
  variantCatalogKey: string | null;
  stationId: string;
  required: boolean;
  station?: { code: string; name: string };
}

function formatRupees(paise: string): string {
  const padded = paise.padStart(3, "0");
  return `${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

let csrfToken = "";

function readCsrfCookie(): string {
  const match = document.cookie.match(/(?:^|; )ts_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : csrfToken;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  const token = readCsrfCookie();
  if (token) headers["x-csrf-token"] = token;
  const response = await fetch(path, {
    credentials: "include",
    ...init,
    headers,
  });
  const body = await response.json().catch(() => ({}));
  if (typeof body?.csrfToken === "string") csrfToken = body.csrfToken;
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Request failed (${response.status})`);
  }
  return body as T;
}

export function App() {
  const [email, setEmail] = useState("owner@example.com");
  const [slug, setSlug] = useState("demo");
  const [password, setPassword] = useState("ChangeMeNow1");
  const [me, setMe] = useState<{ userId: string } | null>(null);
  const [locations, setLocations] = useState<LocationRow[]>([]);
  const [locationId, setLocationId] = useState("");
  const [menus, setMenus] = useState<MenuSummary[]>([]);
  const [menu, setMenu] = useState<MenuDetail | null>(null);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newMenuName, setNewMenuName] = useState("Lunch");
  const [categoryName, setCategoryName] = useState("Tiffins");
  const [itemName, setItemName] = useState("Idli");
  const [itemPrice, setItemPrice] = useState("4000");
  const [stations, setStations] = useState<KitchenStation[]>([]);
  const [routes, setRoutes] = useState<KitchenRoute[]>([]);
  const [stationCode, setStationCode] = useState("DOSA");
  const [stationName, setStationName] = useState("Dosa");
  const [routeItemKey, setRouteItemKey] = useState("");
  const [routeStationId, setRouteStationId] = useState("");
  const [printers, setPrinters] = useState<
    Array<{ id: string; name: string; code: string; isActive: boolean; agentHealth: string; capabilities: string[] }>
  >([]);
  const [printerRoutes, setPrinterRoutes] = useState<
    Array<{ id: string; documentType: string; stationId: string | null; printerId: string; printer?: { code: string }; station?: { code: string } | null }>
  >([]);
  const [printJobs, setPrintJobs] = useState<{
    jobs: Array<{ id: string; documentType: string; status: string; generation: number; lastErrorCode: string | null }>;
    pendingCount: number;
    failedCount: number;
  }>({ jobs: [], pendingCount: 0, failedCount: 0 });
  const [notificationJobs, setNotificationJobs] = useState<{
    jobs: Array<{ id: string; notificationType: string; channel: string; status: string; destinationMasked: string }>;
    pendingCount: number;
    failedCount: number;
  }>({ jobs: [], pendingCount: 0, failedCount: 0 });
  const [printerName, setPrinterName] = useState("Front counter");
  const [printerCode, setPrinterCode] = useState("RECEIPT");
  const [printRouteType, setPrintRouteType] = useState<"CUSTOMER_RECEIPT" | "KOT">("CUSTOMER_RECEIPT");
  const [printRoutePrinterId, setPrintRoutePrinterId] = useState("");
  const [providerAccounts, setProviderAccounts] = useState<
    Array<{
      id: string;
      publicId: string;
      provider: string;
      environment: string;
      status: string;
      secretConfigured: boolean;
      publicCredentialConfigured: boolean;
      webhookSecretConfigured: boolean;
      webhookPath?: string;
    }>
  >([]);
  const [providerMerchantId, setProviderMerchantId] = useState("acct_test");
  const [createWatch, setCreateWatch] = useState<
    Array<{
      paymentId: string;
      orderNumber: string | null;
      provider: string;
      providerCreateStatus: string;
      ageMs: number;
      lastError: string | null;
    }>
  >([]);

  async function refreshMe() {
    try {
      const user = await api<{ userId: string }>("/auth/staff/me");
      setMe(user);
      const locs = await api<LocationRow[]>("/locations");
      setLocations(locs);
      if (!locationId && locs[0]) setLocationId(locs[0].id);
    } catch {
      setMe(null);
    }
  }

  useEffect(() => {
    void refreshMe();
  }, []);

  useEffect(() => {
    if (!me || !locationId) return;
    void loadLocation();
  }, [me, locationId]);

  async function loadLocation() {
    const [menuRows, taxes, stationRows, routeRows, printerRows, printerRouteRows, jobRows, notifyRows, accounts, watch] =
      await Promise.all([
        api<MenuSummary[]>(`/locations/${locationId}/menus`),
        api<TaxRate[]>(`/locations/${locationId}/tax-rates`),
        api<KitchenStation[]>(`/locations/${locationId}/kitchen/stations`).catch(() => []),
        api<KitchenRoute[]>(`/locations/${locationId}/kitchen/routes`).catch(() => []),
        api<typeof printers>(`/locations/${locationId}/printers`).catch(() => []),
        api<typeof printerRoutes>(`/locations/${locationId}/printer-routes`).catch(() => []),
        api<typeof printJobs>(`/locations/${locationId}/print-jobs`).catch(() => ({
          jobs: [],
          pendingCount: 0,
          failedCount: 0,
        })),
        api<typeof notificationJobs>(`/locations/${locationId}/notification-jobs`).catch(() => ({
          jobs: [],
          pendingCount: 0,
          failedCount: 0,
        })),
        api<typeof providerAccounts>("/provider-accounts").catch(() => []),
        api<typeof createWatch>(`/locations/${locationId}/payments/provider-create-watch`).catch(() => []),
      ]);
    setMenus(menuRows);
    setTaxRates(taxes);
    setStations(stationRows);
    setRoutes(routeRows);
    setPrinters(printerRows);
    setPrinterRoutes(printerRouteRows);
    setPrintJobs(jobRows);
    setNotificationJobs(notifyRows);
    setProviderAccounts(accounts);
    setCreateWatch(watch);
    if (!routeStationId && stationRows[0]) setRouteStationId(stationRows[0].id);
    if (!printRoutePrinterId && printerRows[0]) setPrintRoutePrinterId(printerRows[0].id);
    if (menuRows[0]) {
      const detail = await api<MenuDetail>(`/locations/${locationId}/menus/${menuRows[0].id}`);
      setMenu(detail);
    } else {
      setMenu(null);
    }
  }

  async function run(action: () => Promise<void>) {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    }
  }

  if (!me) {
    return (
      <main className="page">
        <h1>TokenSystem menu admin</h1>
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api("/auth/staff/login", {
                method: "POST",
                body: JSON.stringify({ organizationSlug: slug, email, password }),
              });
              await refreshMe();
            });
          }}
        >
          <label>
            Organization slug
            <input value={slug} onChange={(event) => setSlug(event.target.value)} />
          </label>
          <label>
            Email
            <input value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <button type="submit">Sign in</button>
          {error ? <p className="error">{error}</p> : null}
        </form>
      </main>
    );
  }

  return (
    <main className="page">
      <header className="bar">
        <h1>Menu admin</h1>
        <select value={locationId} onChange={(event) => setLocationId(event.target.value)}>
          {locations.map((location) => (
            <option key={location.id} value={location.id}>
              {location.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() =>
            void run(async () => {
              await api("/auth/staff/logout", { method: "POST" });
              setMe(null);
            })
          }
        >
          Sign out
        </button>
      </header>
      {error ? <p className="error">{error}</p> : null}

      <section className="card">
        <h2>Provider accounts</h2>
        <p className="muted">Secrets stay in environment refs. UI shows configured / missing only.</p>
        <div className="row">
          <input value={providerMerchantId} onChange={(event) => setProviderMerchantId(event.target.value)} />
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                const created = await api<{ id: string }>(`/provider-accounts`, {
                  method: "POST",
                  body: JSON.stringify({
                    provider: "RAZORPAY",
                    environment: "TEST",
                    externalMerchantId: providerMerchantId,
                    secretRef: "env:RAZORPAY_KEY_SECRET",
                    publicCredentialRef: "env:RAZORPAY_KEY_ID",
                    webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET",
                    locationId,
                  }),
                });
                await api(`/locations/${locationId}/settings`, {
                  method: "PATCH",
                  body: JSON.stringify({ providerAccountId: created.id }),
                });
                await loadLocation();
              })
            }
          >
            Add TEST Razorpay
          </button>
        </div>
        <ul>
          {providerAccounts.map((account) => (
            <li key={account.id}>
              {account.provider} · {account.environment} · {account.status} · key{" "}
              {account.publicCredentialConfigured ? "configured" : "missing"} · webhook secret{" "}
              {account.webhookSecretConfigured || account.provider !== "RAZORPAY" ? "configured" : "missing"}
              {account.webhookPath ? ` · ${account.webhookPath}` : ""}
            </li>
          ))}
        </ul>
        <h3>Provider create watch</h3>
        <ul>
          {createWatch.length === 0 ? <li className="muted">No uncertain or in-flight creates</li> : null}
          {createWatch.map((row) => (
            <li key={row.paymentId}>
              {row.orderNumber ?? row.paymentId} · {row.provider} · {row.providerCreateStatus} · {Math.round(row.ageMs / 1000)}s
              {row.lastError ? ` · ${row.lastError}` : ""}
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>Menus</h2>
        <div className="row">
          <input value={newMenuName} onChange={(event) => setNewMenuName(event.target.value)} />
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                const created = await api<MenuSummary>(`/locations/${locationId}/menus`, {
                  method: "POST",
                  body: JSON.stringify({ name: newMenuName }),
                });
                await loadLocation();
                setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${created.id}`));
              })
            }
          >
            Create draft
          </button>
        </div>
        <ul>
          {menus.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                onClick={() =>
                  void run(async () => {
                    setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${row.id}`));
                  })
                }
              >
                {row.name} · {row.status} · v{row.version}
              </button>
            </li>
          ))}
        </ul>
      </section>

      {menu ? (
        <section className="card">
          <h2>
            {menu.name} <span className="muted">{menu.status} v{menu.version}</span>
          </h2>
          <div className="row">
            <button
              type="button"
              onClick={() =>
                void run(async () => {
                  await api(`/locations/${locationId}/menus/${menu.id}/publish`, { method: "POST" });
                  await loadLocation();
                  setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${menu.id}`));
                })
              }
            >
              Publish
            </button>
            <button
              type="button"
              onClick={() =>
                void run(async () => {
                  if (taxRates.length > 0) return;
                  await api(`/locations/${locationId}/tax-rates`, {
                    method: "POST",
                    body: JSON.stringify({ code: "GST_5", name: "GST 5%", rateBps: 500, inclusive: true }),
                  });
                  await loadLocation();
                })
              }
            >
              Add GST 5%
            </button>
          </div>
          <p className="muted">Tax rates: {taxRates.map((tax) => `${tax.code} ${tax.rateBps}bps`).join(", ") || "none"}</p>

          <h3>Schedule</h3>
          <ul>
            {menu.schedules.map((schedule) => (
              <li key={schedule.id}>
                {schedule.name} {schedule.startTime}–{schedule.endTime} days {schedule.daysOfWeek.join(",")}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                await api(`/locations/${locationId}/menus/${menu.id}/schedules`, {
                  method: "POST",
                  body: JSON.stringify({
                    name: "Lunch",
                    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
                    startTime: "11:00",
                    endTime: "16:00",
                  }),
                });
                setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${menu.id}`));
              })
            }
          >
            Add lunch window
          </button>

          <h3>Categories / items</h3>
          <div className="row">
            <input value={categoryName} onChange={(event) => setCategoryName(event.target.value)} />
            <button
              type="button"
              onClick={() =>
                void run(async () => {
                  await api(`/locations/${locationId}/menus/${menu.id}/categories`, {
                    method: "POST",
                    body: JSON.stringify({ name: categoryName }),
                  });
                  setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${menu.id}`));
                })
              }
            >
              Add category
            </button>
          </div>
          {menu.categories.map((category) => (
            <div key={category.id} className="block">
              <h4>{category.name}</h4>
              <div className="row">
                <input value={itemName} onChange={(event) => setItemName(event.target.value)} />
                <input value={itemPrice} onChange={(event) => setItemPrice(event.target.value)} />
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await api(`/locations/${locationId}/categories/${category.id}/items`, {
                        method: "POST",
                        body: JSON.stringify({
                          name: itemName,
                          basePricePaise: itemPrice,
                          taxRateId: taxRates[0]?.id ?? null,
                        }),
                      });
                      setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${menu.id}`));
                    })
                  }
                >
                  Add item (paise)
                </button>
              </div>
              <ul>
                {category.items.map((item) => (
                  <li key={item.id}>
                    {item.name} · ₹{formatRupees(item.basePricePaise)}
                    {item.isSoldOut ? " · sold out" : ""}
                    <button
                      type="button"
                      onClick={() =>
                        void run(async () => {
                          await api(`/locations/${locationId}/items/${item.id}/availability`, {
                            method: "POST",
                            body: JSON.stringify({ state: item.isSoldOut ? "AVAILABLE" : "SOLD_OUT" }),
                          });
                          setMenu(await api<MenuDetail>(`/locations/${locationId}/menus/${menu.id}`));
                        })
                      }
                    >
                      {item.isSoldOut ? "Restock" : "Sold out"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ) : null}

      <section className="card">
        <h2>Kitchen stations</h2>
        <div className="row">
          <input value={stationCode} onChange={(event) => setStationCode(event.target.value)} />
          <input value={stationName} onChange={(event) => setStationName(event.target.value)} />
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                await api(`/locations/${locationId}/kitchen/stations`, {
                  method: "POST",
                  body: JSON.stringify({ code: stationCode, name: stationName }),
                });
                await loadLocation();
              })
            }
          >
            Add station
          </button>
        </div>
        <ul>
          {stations.map((station) => (
            <li key={station.id}>
              {station.code} · {station.name}
              {station.isDefault ? " · default" : ""}
              {station.isActive ? "" : " · inactive"}
              {station.isActive ? (
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await api(`/locations/${locationId}/kitchen/stations/${station.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({ isActive: false }),
                      });
                      await loadLocation();
                    })
                  }
                >
                  Deactivate
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        <h3>Routes (catalogKey)</h3>
        <div className="row">
          <input
            placeholder="item catalogKey"
            value={routeItemKey}
            onChange={(event) => setRouteItemKey(event.target.value)}
          />
          <select value={routeStationId} onChange={(event) => setRouteStationId(event.target.value)}>
            {stations
              .filter((station) => station.isActive)
              .map((station) => (
                <option key={station.id} value={station.id}>
                  {station.code}
                </option>
              ))}
          </select>
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                await api(`/locations/${locationId}/kitchen/routes`, {
                  method: "POST",
                  body: JSON.stringify({ itemCatalogKey: routeItemKey, stationId: routeStationId }),
                });
                await loadLocation();
              })
            }
          >
            Add route
          </button>
        </div>
        <ul>
          {routes.map((route) => (
            <li key={route.id}>
              {route.itemCatalogKey.slice(0, 8)} → {route.station?.code ?? route.stationId}
              {route.required ? "" : " · optional"}
              <button
                type="button"
                onClick={() =>
                  void run(async () => {
                    await api(`/locations/${locationId}/kitchen/routes/${route.id}`, { method: "DELETE" });
                    await loadLocation();
                  })
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>Printers</h2>
        <p className="muted">
          Pending {printJobs.pendingCount} · Failed {printJobs.failedCount} · Notifications pending{" "}
          {notificationJobs.pendingCount}
        </p>
        <div className="row">
          <input value={printerName} onChange={(event) => setPrinterName(event.target.value)} />
          <input value={printerCode} onChange={(event) => setPrinterCode(event.target.value)} />
          <p className="muted">V1 supports MOCK printers only.</p>
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                await api(`/locations/${locationId}/printers`, {
                  method: "POST",
                  body: JSON.stringify({
                    name: printerName,
                    code: printerCode,
                    connectionType: "MOCK",
                    capabilities: ["RECEIPT", "KOT"],
                  }),
                });
                await loadLocation();
              })
            }
          >
            Add MOCK printer
          </button>
        </div>
        <ul>
          {printers.map((printer) => (
            <li key={printer.id}>
              {printer.code} · {printer.name} · {printer.agentHealth}
              {printer.isActive ? "" : " · inactive"}
              {printer.isActive ? (
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await api(`/locations/${locationId}/printers/${printer.id}`, {
                        method: "PATCH",
                        body: JSON.stringify({ isActive: false }),
                      });
                      await loadLocation();
                    })
                  }
                >
                  Deactivate
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        <h3>Print routes</h3>
        <div className="row">
          <select
            value={printRouteType}
            onChange={(event) => setPrintRouteType(event.target.value as "CUSTOMER_RECEIPT" | "KOT")}
          >
            <option value="CUSTOMER_RECEIPT">Receipt</option>
            <option value="KOT">KOT</option>
          </select>
          <select value={printRoutePrinterId} onChange={(event) => setPrintRoutePrinterId(event.target.value)}>
            {printers
              .filter((printer) => printer.isActive)
              .map((printer) => (
                <option key={printer.id} value={printer.id}>
                  {printer.code}
                </option>
              ))}
          </select>
          {printRouteType === "KOT" ? (
            <select value={routeStationId} onChange={(event) => setRouteStationId(event.target.value)}>
              {stations
                .filter((station) => station.isActive)
                .map((station) => (
                  <option key={station.id} value={station.id}>
                    {station.code}
                  </option>
                ))}
            </select>
          ) : null}
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                await api(`/locations/${locationId}/printer-routes`, {
                  method: "POST",
                  body: JSON.stringify({
                    documentType: printRouteType,
                    printerId: printRoutePrinterId,
                    stationId: printRouteType === "KOT" ? routeStationId : null,
                  }),
                });
                await loadLocation();
              })
            }
          >
            Add print route
          </button>
        </div>
        <ul>
          {printerRoutes.map((route) => (
            <li key={route.id}>
              {route.documentType} {route.station?.code ?? ""} → {route.printer?.code ?? route.printerId}
              <button
                type="button"
                onClick={() =>
                  void run(async () => {
                    await api(`/locations/${locationId}/printer-routes/${route.id}`, { method: "DELETE" });
                    await loadLocation();
                  })
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        <h3>Print jobs</h3>
        <ul>
          {printJobs.jobs.map((job) => (
            <li key={job.id}>
              {job.documentType} · {job.status} · gen {job.generation}
              {job.lastErrorCode ? ` · ${job.lastErrorCode}` : ""}
              <button
                type="button"
                onClick={() =>
                  void run(async () => {
                    await api(`/print-jobs/${job.id}/reprint`, { method: "POST" });
                    await loadLocation();
                  })
                }
              >
                Reprint
              </button>
            </li>
          ))}
        </ul>
        <h3>Notifications</h3>
        <ul>
          {notificationJobs.jobs.map((job) => (
            <li key={job.id}>
              {job.notificationType} · {job.channel} · {job.status} · {job.destinationMasked}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
