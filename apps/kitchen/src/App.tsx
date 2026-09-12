import { useEffect, useState } from "react";
import { api, type KitchenTask } from "./api";
import { loadDevice, saveDevice } from "./storage";

function ageLabel(iso: string | null): string {
  if (!iso) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  return minutes < 1 ? "just now" : `${minutes}m`;
}

export function App() {
  const [pairingCode, setPairingCode] = useState("");
  const [error, setError] = useState("");
  const [locationId, setLocationId] = useState(loadDevice()?.locationId ?? "");
  const [tasks, setTasks] = useState<KitchenTask[]>([]);
  const [ready, setReady] = useState(Boolean(loadDevice()));

  useEffect(() => {
    if (!ready) return;
    void bootstrap();
  }, [ready]);

  useEffect(() => {
    if (!ready || !locationId) return;
    const timer = window.setInterval(() => {
      void loadQueue();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [ready, locationId]);

  useEffect(() => {
    if (!ready || !locationId) return;
    const device = loadDevice();
    if (!device) return;
    let socket: WebSocket | null = null;
    let closed = false;
    const connect = async () => {
      try {
        const issued = await api<{ ticket: string }>("/devices/me/ws-ticket", {
          method: "POST",
          body: JSON.stringify({ purpose: "KITCHEN_WS" }),
        });
        const params = new URLSearchParams({ locationId, ticket: issued.ticket });
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        socket = new WebSocket(`${protocol}://${window.location.host}/ws/kitchen?${params}`);
      } catch {
        if (!closed) {
          window.setTimeout(() => {
            void connect();
          }, 2000);
        }
        return;
      }
      socket.onmessage = () => {
        void loadQueue();
      };
      socket.onclose = () => {
        if (!closed) {
          void loadQueue();
          window.setTimeout(() => {
            void connect();
          }, 2000);
        }
      };
    };
    void connect();
    return () => {
      closed = true;
      socket?.close();
    };
  }, [ready, locationId]);

  async function bootstrap() {
    setError("");
    try {
      const ping = await api<{ locationId: string }>("/devices/me/ping", { method: "POST" });
      const device = loadDevice();
      if (device) saveDevice({ ...device, locationId: ping.locationId });
      setLocationId(ping.locationId);
      await loadQueue(ping.locationId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load kitchen queue");
    }
  }

  async function loadQueue(id = locationId) {
    if (!id) return;
    const body = await api<{ tasks: KitchenTask[] }>(`/locations/${id}/kitchen/tasks`);
    setTasks(body.tasks);
  }

  async function pair() {
    setError("");
    try {
      const redeemed = await api<{ deviceId: string; deviceSigningKey: string }>("/devices/redeem", {
        method: "POST",
        body: JSON.stringify({ pairingCode }),
      });
      saveDevice(redeemed);
      setReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing failed");
    }
  }

  async function act(taskId: string, action: "start" | "complete") {
    setError("");
    try {
      await api(`/kitchen/tasks/${taskId}/${action}`, { method: "POST", body: "{}" });
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kitchen action failed");
    }
  }

  if (!ready) {
    return (
      <main className="page">
        <h1>Kitchen display</h1>
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            void pair();
          }}
        >
          <label>
            Pairing code
            <input value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} />
          </label>
          <button type="submit">Pair KITCHEN_DISPLAY</button>
          {error ? <p className="error">{error}</p> : null}
        </form>
      </main>
    );
  }

  return (
    <main className="page">
      <header className="bar">
        <h1>Kitchen</h1>
        <button type="button" onClick={() => void loadQueue()}>
          Refresh
        </button>
      </header>
      {error ? <p className="error">{error}</p> : null}
      <section className="queue">
        {tasks.map((task) => (
          <article key={task.id} className={`ticket ${task.fulfillmentType === "TAKEAWAY" ? "takeaway" : "dinein"}`}>
            <p className="token">{task.tokenNumber}</p>
            <p className="meta">
              {task.orderNumber ?? task.orderId.slice(0, 8)} · {ageLabel(task.confirmedAt ?? task.createdAt)} ·{" "}
              <span className="mode">{task.fulfillmentType === "TAKEAWAY" ? "TAKEAWAY" : "DINE IN"}</span>
            </p>
            <p className="item">
              {task.quantity}× {task.itemName}
              {task.variantName ? ` (${task.variantName})` : ""}
            </p>
            {task.modifierSummary ? <p className="mods">{task.modifierSummary}</p> : null}
            <p className="status">{task.status}</p>
            <div className="row">
              {task.status === "QUEUED" ? (
                <button type="button" onClick={() => void act(task.id, "start")}>
                  Start
                </button>
              ) : null}
              {task.status !== "COMPLETED" ? (
                <button type="button" onClick={() => void act(task.id, "complete")}>
                  Complete
                </button>
              ) : null}
            </div>
          </article>
        ))}
        {tasks.length === 0 ? <p className="muted">No active tickets</p> : null}
      </section>
    </main>
  );
}
