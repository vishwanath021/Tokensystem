import { useEffect, useMemo, useState } from "react";
import { OrderingApiError, api, type CustomerOrder, type PublishedCatalog } from "./api";
import { checkoutConfigFromPayment, kioskPaymentPresentation, launchRazorpayCheckout } from "./razorpay-checkout";
import { emptyKioskContactUi } from "./contact-ui";
import {
  clearCustomerOrder,
  loadDevice,
  loadOrderCapability,
  saveDevice,
  saveOrderCapability,
} from "./storage";

type Screen = "setup" | "menu" | "item" | "cart" | "placed";

const KIOSK_IDLE_MS = Number(import.meta.env.VITE_KIOSK_IDLE_MS) || 120_000;

function formatRupees(paise: string): string {
  const padded = paise.padStart(3, "0");
  return `₹${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

function isMobileMode(): boolean {
  return new URLSearchParams(window.location.search).get("mode") === "mobile";
}

export function App() {
  const mobile = isMobileMode();
  const [screen, setScreen] = useState<Screen>("setup");
  const [pairingCode, setPairingCode] = useState("");
  const [error, setError] = useState("");
  const [catalog, setCatalog] = useState<PublishedCatalog | null>(null);
  const [order, setOrder] = useState<CustomerOrder | null>(null);
  const [categoryId, setCategoryId] = useState("");
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [variantKey, setVariantKey] = useState<string | null>(null);
  const [modifierIds, setModifierIds] = useState<string[]>([]);
  const [quantity, setQuantity] = useState(1);
  const [fulfillmentType, setFulfillmentType] = useState<"DINE_IN" | "TAKEAWAY">("DINE_IN");
  const [pendingReprice, setPendingReprice] = useState<CustomerOrder | null>(null);
  const [soldOutMessage, setSoldOutMessage] = useState("");
  const [payment, setPayment] = useState<CustomerOrder["payment"]>(null);
  const [paying, setPaying] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [receiptOptIn, setReceiptOptIn] = useState(false);
  const [readyOptIn, setReadyOptIn] = useState(false);

  const items = useMemo(
    () => catalog?.menus.flatMap((menu) => menu.categories.flatMap((category) => category.items.map((item) => ({ item, category })))) ?? [],
    [catalog],
  );
  const categories = useMemo(() => {
    const seen = new Map<string, string>();
    for (const row of items) seen.set(row.category.id, row.category.name);
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  }, [items]);
  const selected = items.find((row) => row.item.catalogKey === selectedItemKey)?.item;

  useEffect(() => {
    if (!mobile && !loadDevice()) {
      setScreen("setup");
      return;
    }
    void bootstrap();
  }, [mobile]);

  useEffect(() => {
    if (mobile || screen === "setup") return;
    let timer = window.setTimeout(() => startNewOrder(), KIOSK_IDLE_MS);
    const bump = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => startNewOrder(), KIOSK_IDLE_MS);
    };
    window.addEventListener("pointerdown", bump);
    window.addEventListener("keydown", bump);
    window.addEventListener("touchstart", bump);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
      window.removeEventListener("touchstart", bump);
    };
  }, [mobile, screen]);

  async function bootstrap() {
    setError("");
    try {
      const menu = await api<PublishedCatalog>("/menu");
      setCatalog(menu);
      setCategoryId(menu.menus[0]?.categories[0]?.id ?? "");
      const existing = loadOrderCapability();
      if (existing) {
        const current = await api<CustomerOrder>(`/orders/${existing.orderId}`);
        setOrder(current);
        if (current.fulfillmentType === "TAKEAWAY" || current.fulfillmentType === "DINE_IN") {
          setFulfillmentType(current.fulfillmentType);
        }
        if (["AWAITING_PAYMENT", "CONFIRMED", "PREPARING", "READY"].includes(current.status)) setScreen("placed");
        else setScreen("menu");
      } else {
        setScreen("menu");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load menu");
      setScreen(mobile ? "menu" : "setup");
    }
  }

  async function pairDevice() {
    setError("");
    try {
      const redeemed = await api<{ deviceId: string; deviceSigningKey: string }>("/devices/redeem", {
        method: "POST",
        body: JSON.stringify({ pairingCode: pairingCode.trim() }),
      });
      saveDevice({ deviceId: redeemed.deviceId, deviceSigningKey: redeemed.deviceSigningKey });
      await bootstrap();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing failed");
    }
  }

  async function ensureDraft(): Promise<CustomerOrder> {
    if (order && order.status === "DRAFT") return order;
    const created = await api<{ order: CustomerOrder; orderAccessToken: string }>("/orders/drafts", {
      method: "POST",
      body: JSON.stringify({ fulfillmentType }),
    });
    saveOrderCapability({ orderId: created.order.id, orderAccessToken: created.orderAccessToken });
    setOrder(created.order);
    return created.order;
  }

  async function addSelected() {
    if (!selected) return;
    setError("");
    setSoldOutMessage("");
    try {
      const draft = await ensureDraft();
      const updated = await api<{ order: CustomerOrder }>(`/orders/${draft.id}/items`, {
        method: "POST",
        body: JSON.stringify({
          itemCatalogKey: selected.catalogKey,
          variantCatalogKey: variantKey,
          modifierIds,
          quantity,
          expectedRevision: draft.revision,
        }),
      });
      setOrder(updated.order);
      setScreen("cart");
    } catch (err) {
      if (err instanceof OrderingApiError && err.error.code === "ITEM_UNAVAILABLE") {
        setSoldOutMessage("That item is sold out or no longer available.");
        return;
      }
      setError(err instanceof Error ? err.message : "Could not add item");
    }
  }

  async function changeQty(lineId: string, next: number) {
    if (!order) return;
    const updated = await api<{ order: CustomerOrder }>(`/orders/${order.id}/items/${lineId}`, {
      method: "PATCH",
      body: JSON.stringify({ quantity: next, expectedRevision: order.revision }),
    });
    setOrder(updated.order);
  }

  async function removeLine(lineId: string) {
    if (!order) return;
    const updated = await api<{ order: CustomerOrder }>(`/orders/${order.id}/items/${lineId}?expectedRevision=${order.revision}`, {
      method: "DELETE",
    });
    setOrder(updated.order);
  }

  async function changeMode(mode: "DINE_IN" | "TAKEAWAY") {
    setFulfillmentType(mode);
    if (!order) return;
    const updated = await api<{ order: CustomerOrder }>(`/orders/${order.id}/service-mode`, {
      method: "PATCH",
      body: JSON.stringify({ fulfillmentType: mode, expectedRevision: order.revision }),
    });
    setOrder(updated.order);
  }

  async function place(current = order) {
    if (!current) return;
    setError("");
    setSoldOutMessage("");
    try {
      await saveContact(current);
      const placed = await api<{ order: CustomerOrder }>(`/orders/${current.id}/place`, {
        method: "POST",
        idempotencyKey: `kiosk-place-${current.id}-${current.revision}`,
        body: JSON.stringify({
          expectedRevision: current.revision,
          expectedTotalPaise: current.totalPaise,
          fulfillmentType,
        }),
      });
      setOrder(placed.order);
      setPayment(placed.order.payment ?? null);
      setPendingReprice(null);
      setScreen("placed");
    } catch (err) {
      if (err instanceof OrderingApiError && err.error.code === "REPRICE_REQUIRED" && err.error.details?.order) {
        setPendingReprice(err.error.details.order);
        setOrder(err.error.details.order);
        return;
      }
      if (err instanceof OrderingApiError && err.error.code === "ITEM_UNAVAILABLE") {
        setSoldOutMessage("An item in the cart is no longer available.");
        return;
      }
      if (err instanceof OrderingApiError && err.error.code === "ORDER_EXPIRED") {
        startNewOrder();
        setError("This order expired. Start a new order.");
        return;
      }
      setError(err instanceof Error ? err.message : "Could not place order");
    }
  }

  async function startPayment(method: "UPI" | "CASH") {
    if (!order) return;
    setError("");
    setPaying(true);
    try {
      const created = await api<{ payment: NonNullable<CustomerOrder["payment"]> }>(`/orders/${order.id}/payments`, {
        method: "POST",
        body: JSON.stringify({ method }),
      });
      setPayment(created.payment);
      const checkout = checkoutConfigFromPayment(created.payment.action);
      if (checkout) {
        const outcome = await launchRazorpayCheckout(checkout);
        if (outcome === "unavailable") {
          setError("Checkout could not be opened. You can retry without losing this order.");
        }
        if (outcome === "browser_acknowledged") await refreshOrder();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start payment");
    } finally {
      setPaying(false);
    }
  }

  async function refreshOrder() {
    if (!order) return;
    const latest = await api<CustomerOrder>(`/orders/${order.id}`);
    setOrder(latest);
    setPayment(latest.payment ?? null);
  }

  useEffect(() => {
    const terminal = new Set(["READY", "EXPIRED", "CANCELLED"]);
    if (screen !== "placed" || !order || terminal.has(order.status)) return;
    const timer = window.setInterval(() => {
      void refreshOrder();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [screen, order?.id, order?.status]);

  function startNewOrder() {
    clearCustomerOrder();
    setOrder(null);
    setPayment(null);
    setPendingReprice(null);
    setSelectedItemKey(null);
    setSoldOutMessage("");
    setError("");
    const cleared = emptyKioskContactUi();
    setPhoneNumber(cleared.phoneNumber);
    setReceiptOptIn(cleared.receiptOptIn);
    setReadyOptIn(cleared.readyNotificationOptIn);
    setScreen("menu");
  }

  async function saveContact(current: CustomerOrder) {
    if (!phoneNumber.trim() && !receiptOptIn && !readyOptIn) return;
    const updated = await api<{ order: CustomerOrder }>(`/orders/${current.id}/contact`, {
      method: "PATCH",
      body: JSON.stringify({
        phoneNumber: phoneNumber.trim() || null,
        receiptOptIn,
        readyNotificationOptIn: readyOptIn,
      }),
    });
    setOrder(updated.order);
  }

  function openItem(catalogKey: string) {
    const item = items.find((row) => row.item.catalogKey === catalogKey)?.item;
    setSelectedItemKey(catalogKey);
    setVariantKey(item?.variants[0]?.catalogKey ?? null);
    setModifierIds(
      item?.modifierGroups
        .filter((group) => group.required)
        .flatMap((group) => (group.modifiers[0] ? [group.modifiers[0].id] : [])) ?? [],
    );
    setQuantity(1);
    setScreen("item");
  }

  function toggleModifier(groupMax: number, modifierId: string) {
    setModifierIds((current) => {
      if (current.includes(modifierId)) return current.filter((id) => id !== modifierId);
      if (groupMax <= 1) {
        const group = selected?.modifierGroups.find((row) => row.modifiers.some((modifier) => modifier.id === modifierId));
        const groupIds = new Set(group?.modifiers.map((modifier) => modifier.id));
        return [...current.filter((id) => !groupIds.has(id)), modifierId];
      }
      if (current.filter((id) => selected?.modifierGroups.some((group) => group.modifiers.some((modifier) => modifier.id === id && group.maxSelect === groupMax))).length >= groupMax) {
        return current;
      }
      return [...current, modifierId];
    });
  }

  return (
    <div className="page">
      <header className="bar">
        <strong>{mobile ? "Mobile order" : "Kiosk"}</strong>
        <span className="muted">{mobile ? "Catalog session" : "Device HMAC"}</span>
        {order && screen !== "placed" ? (
          <button type="button" onClick={() => setScreen("cart")}>
            Cart · {formatRupees(order.totalPaise)}
          </button>
        ) : null}
      </header>

      {error ? <p className="error">{error}</p> : null}
      {soldOutMessage ? <p className="error">{soldOutMessage}</p> : null}

      {screen === "setup" ? (
        <section className="card">
          <h1>Pair this kiosk</h1>
          <p className="muted">Device credentials stay in localStorage. Customer carts use sessionStorage and are cleared by Start New Order.</p>
          <label>
            Pairing code
            <input value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} />
          </label>
          <button type="button" onClick={() => void pairDevice()}>
            Pair
          </button>
        </section>
      ) : null}

      {screen === "menu" ? (
        <section className="layout">
          <nav className="card">
            {categories.map((category) => (
              <button key={category.id} type="button" className={category.id === categoryId ? "active" : ""} onClick={() => setCategoryId(category.id)}>
                {category.name}
              </button>
            ))}
          </nav>
          <div className="grid">
            {items
              .filter((row) => row.category.id === categoryId)
              .map(({ item }) => (
                <button key={item.catalogKey} type="button" className="card item" disabled={!item.available} onClick={() => openItem(item.catalogKey)}>
                  <strong>{item.name}</strong>
                  <span>{formatRupees(item.pricePaise)}</span>
                  {!item.available ? <em>Sold out</em> : null}
                </button>
              ))}
          </div>
        </section>
      ) : null}

      {screen === "item" && selected ? (
        <section className="card">
          <button type="button" className="link" onClick={() => setScreen("menu")}>
            Back
          </button>
          <h2>{selected.name}</h2>
          <p>{selected.description}</p>
          {selected.variants.length > 0 ? (
            <fieldset>
              <legend>Size</legend>
              {selected.variants.map((variant) => (
                <label key={variant.catalogKey}>
                  <input
                    type="radio"
                    checked={variantKey === variant.catalogKey}
                    disabled={!variant.available}
                    onChange={() => setVariantKey(variant.catalogKey)}
                  />
                  {variant.name} · {formatRupees(variant.pricePaise)}
                </label>
              ))}
            </fieldset>
          ) : null}
          {selected.modifierGroups.map((group) => (
            <fieldset key={group.catalogKey}>
              <legend>
                {group.name}
                {group.required ? " (required)" : ""}
              </legend>
              {group.modifiers.map((modifier) => (
                <label key={modifier.id}>
                  <input
                    type={group.maxSelect <= 1 ? "radio" : "checkbox"}
                    checked={modifierIds.includes(modifier.id)}
                    disabled={!modifier.available}
                    onChange={() => toggleModifier(group.maxSelect, modifier.id)}
                  />
                  {modifier.name} · {formatRupees(modifier.priceDeltaPaise)}
                </label>
              ))}
            </fieldset>
          ))}
          <label>
            Quantity
            <input type="number" min={1} max={99} value={quantity} onChange={(event) => setQuantity(Number(event.target.value))} />
          </label>
          <button type="button" onClick={() => void addSelected()}>
            Add to cart
          </button>
        </section>
      ) : null}

      {screen === "cart" && order ? (
        <section className="card">
          <h2>Cart</h2>
          <div className="row">
            <button type="button" className={fulfillmentType === "DINE_IN" ? "active" : ""} onClick={() => void changeMode("DINE_IN")}>
              Dine in
            </button>
            <button type="button" className={fulfillmentType === "TAKEAWAY" ? "active" : ""} onClick={() => void changeMode("TAKEAWAY")}>
              Takeaway
            </button>
          </div>
          <ul>
            {order.items.map((item) => (
              <li key={item.id}>
                {item.name}
                {item.variantName ? ` · ${item.variantName}` : ""} × {item.quantity} · {formatRupees(item.lineTotalPaise)}
                <div className="row">
                  <button type="button" onClick={() => void changeQty(item.id, Math.max(1, item.quantity - 1))}>
                    -
                  </button>
                  <button type="button" onClick={() => void changeQty(item.id, Math.min(99, item.quantity + 1))}>
                    +
                  </button>
                  <button type="button" onClick={() => void removeLine(item.id)}>
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <p>
            Subtotal {formatRupees(order.subtotalPaise)} · Tax {formatRupees(order.taxPaise)} · <strong>Total {formatRupees(order.totalPaise)}</strong>
          </p>
          <p className="muted">Totals come from the server. This screen does not calculate tax.</p>
          {order.customerPhoneEnabled ? (
            <fieldset>
              <legend>Optional alerts</legend>
              <label>
                Phone number for receipt/order-ready alert (optional)
                <input
                  type="tel"
                  autoComplete="off"
                  value={phoneNumber}
                  onChange={(event) => setPhoneNumber(event.target.value)}
                  placeholder="+91XXXXXXXXXX"
                />
              </label>
              <label>
                <input type="checkbox" checked={receiptOptIn} onChange={(event) => setReceiptOptIn(event.target.checked)} />
                Send digital receipt
              </label>
              <label>
                <input type="checkbox" checked={readyOptIn} onChange={(event) => setReadyOptIn(event.target.checked)} />
                Notify me when ready
              </label>
            </fieldset>
          ) : null}
          {pendingReprice ? (
            <div className="notice">
              <p>Prices changed. Confirm the new total {formatRupees(pendingReprice.totalPaise)}.</p>
              <button type="button" onClick={() => void place(pendingReprice)}>
                Confirm new total
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => void place()}>
              Place order
            </button>
          )}
          <button type="button" className="secondary" onClick={() => setScreen("menu")}>
            Add more
          </button>
        </section>
      ) : null}

      {screen === "placed" && order ? (
        <section className="card">
          <h1>{kioskPaymentPresentation(order).heading}</h1>
          <p>
            Reference <strong>{order.orderNumber}</strong>
          </p>
          <p>Status: {order.statusMessage ?? order.status}</p>
          {kioskPaymentPresentation(order).tokenNumber != null ? (
            <p className="token">
              Token <strong>{kioskPaymentPresentation(order).tokenNumber}</strong>
            </p>
          ) : null}
          {!payment && order.status === "AWAITING_PAYMENT" ? (
            <div className="row">
              {(order.allowedPaymentMethods ?? ["UPI", "CASH"]).includes("UPI") ? (
                <button type="button" disabled={paying} onClick={() => void startPayment("UPI")}>
                  Pay with UPI
                </button>
              ) : null}
              {(order.allowedPaymentMethods ?? ["UPI", "CASH"]).includes("CASH") ? (
                <button type="button" disabled={paying} onClick={() => void startPayment("CASH")}>
                  Cash
                </button>
              ) : null}
            </div>
          ) : null}
          {payment?.instruction ? (
            <div className="notice">
              <p>{payment.instruction}</p>
              {payment.providerCreateStatus === "UNCERTAIN" || payment.providerCreateStatus === "IN_FLIGHT" ? (
                <button type="button" disabled={paying} onClick={() => void startPayment("UPI")}>
                  Check payment setup
                </button>
              ) : null}
            </div>
          ) : null}
          {payment?.method === "UPI" && (payment.status === "PENDING" || payment.status === "CREATED") ? (
            <div className="notice">
              {payment.action?.type === "CHECKOUT" ? (
                <>
                  <p>
                    <strong>Complete payment in the checkout window</strong>
                  </p>
                  <p>Token appears only after the server confirms the payment.</p>
                  <button
                    type="button"
                    disabled={paying}
                    onClick={() => {
                      const checkout = checkoutConfigFromPayment(payment.action);
                      if (checkout) void launchRazorpayCheckout(checkout).then(() => refreshOrder());
                    }}
                  >
                    Reopen checkout
                  </button>
                </>
              ) : (
                <>
                  <p>
                    <strong>MOCK QR — not a real UPI payment</strong>
                  </p>
                  <pre>{payment.action?.qrPayload}</pre>
                </>
              )}
              <p>Status: {payment.status}</p>
            </div>
          ) : null}
          {payment?.method === "CASH" && payment.status === "PENDING" ? (
            <p>Please pay at cashier. This order stays unpaid until staff confirm cash.</p>
          ) : null}
          <button type="button" onClick={startNewOrder}>
            Start New Order
          </button>
        </section>
      ) : null}
    </div>
  );
}
